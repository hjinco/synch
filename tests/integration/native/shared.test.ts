import { createHash } from "node:crypto";
import { describe, expect, it, vi, type TestContext } from "bun:test";
import { createVault } from "@synch/sync-testkit/account";
import { recordPass } from "../../harness/coverage";
import { executeActions, expectIdentities, fileBytes, sharedScenarios } from "../../harness/scenarios";
import type { Scenario } from "../../harness/scenario-schema";
import { suiteAccount, testRuntimes } from "../../harness/server";
import { cli } from "../adaptive/cli";
import { checkFiles, nativeDevice, save, type NativeState, type Peer } from "../adaptive/native-device";

async function quiet(peer: Peer, command: "sync" | "pull", cursor: number): Promise<NativeState> {
  const state = peer.report(await peer.command([command]));
  expect(state).toMatchObject({ cursor, pending: false, uploads: 0, commits: 0 });
  return state;
}

async function run(s: Scenario, connect: () => Promise<Peer>) {
  const peers = new Map<string, Peer>();
  for (const name of s.devices) peers.set(name, await connect());
  const all = [...peers.values()];
  const [a] = all;
  for (const entry of s.initial) await save(a, entry.path, fileBytes(entry.content));
  const seed: NativeState = await a.sync();
  expect(seed.pending).toBe(false);
  for (const peer of all.slice(1)) expect((await quiet(peer, "pull", seed.cursor)).ids).toEqual(seed.ids);
  for (const peer of all) await checkFiles(peer, s.initial);
  const cursor = seed.cursor + s.changes;
  const stops = [];
  if (s.sync === "automatic") {
    // Withhold the writer's watcher for an unnoticed save. The receiving
    // client still needs a real socket notification to catch up.
    const first = s.actions[0];
    for (const peer of all) {
      if (first.op !== "writeUnnoticed" || peer !== peers.get(first.device)) stops.push(await peer.watch());
    }
  }

  await executeActions(s, new Map([...peers].map(([name, peer]) => [name, nativeDevice(peer, s.initial, seed.cursor)])));
  switch (s.sync) {
    default:
      for (const name of s.sync) await peers.get(name)!.sync();
      break;
    case "together": await Promise.all(all.map(peer => peer.sync())); break;
    case "automatic":
      // No pull, scan or shutdown until both disks show the expected bytes.
      await vi.waitFor(async () => {
        for (const peer of all) {
          await checkFiles(peer, s.expected);
          expect(await peer.inspect()).toMatchObject({ cursor, pending: false, recovering: false });
        }
      }, { timeout: 15000 });
      for (const stop of stops) await stop();
      break;
  }

  const states = [];
  for (const peer of all) {
    states.push(await quiet(peer, "pull", cursor));
    await checkFiles(peer, s.expected);
  }
  const ids = states[0].ids;
  for (const state of states.slice(1)) expect(state.ids).toEqual(ids);
  expect(Object.keys(ids).sort()).toEqual(s.expected.map(f => f.path).sort());
  expect(new Set(Object.values(ids)).size).toBe(s.expected.length);
  expectIdentities(s, new Map(Object.entries(seed.ids)), new Map(Object.entries(ids)));
  const fresh = await connect();
  expect((await quiet(fresh, "pull", cursor)).ids).toEqual(ids);
  await checkFiles(fresh, s.expected);
  for (const peer of [...all, fresh]) {
    expect((await quiet(peer, "sync", cursor)).ids).toEqual(ids);
    await checkFiles(peer, s.expected);
  }
}

describe.each(testRuntimes())("native sync (%s)", runtime => {
  const account = suiteAccount(runtime);
  async function newVault(context?: TestContext) {
    const { baseUrl, cookie, bearer } = account();
    if (!bearer) throw new Error("Missing local test session");
    const vault = await createVault(baseUrl, cookie);
    return () => cli(baseUrl, bearer, vault.id, false, { shared: true, context });
  }
  it.runIf(runtime === "self-host")("observes committed files without scanning or transferring a draft", async () => {
    const connect = await newVault();
    const writer = await connect();
    const reader = await connect();
    const hash = (text: string) => createHash("sha256").update(text).digest("hex");
    await writer.write("note.md", "published");
    const seed: NativeState = await writer.sync();
    const id = seed.ids["note.md"];
    expect(await reader.pull()).toBe(seed.cursor);
    const clean = {
      cursor: seed.cursor, pending: false, recovering: false,
      entries: [{ path: "note.md", id, hash: hash("published") }],
    };
    expect(await reader.inspect()).toEqual(clean);
    await writer.write("note.md", "draft");
    expect(await writer.inspect()).toEqual(clean);
    expect(await writer.note()).toBe("draft");
    await writer.offlineScan();
    const draft = { ...clean, pending: true, entries: [{ path: "note.md", id, hash: hash("draft") }] };
    expect(await writer.inspect()).toEqual(draft);
    await writer.during("upload", async () => {
      expect(await writer.inspect()).toEqual(draft);
      expect(await reader.inspect()).toEqual(clean);
      expect(await reader.note()).toBe("published");
    });
    expect(await reader.inspect()).toEqual(clean);
    expect(await reader.note()).toBe("published");
    expect(await reader.pull()).toBe(seed.cursor + 1);
    expect(await reader.note()).toBe("draft");
  });
  it.runIf(runtime === "self-host")("requires the selected transfer and closes the paused CLI on edit failure", async () => {
    const connect = await newVault();
    const peer = await connect();
    const edit = vi.fn(async () => {});
    await expect(peer.during("download", edit)).rejects.toThrow("Exited before download");
    expect(edit).not.toHaveBeenCalled();
    await peer.write("note.md", "draft");
    const failure = new Error("could not move note");
    await expect(peer.during("upload", async () => { throw failure; })).rejects.toBe(failure);
    expect(await peer.note()).toBe("draft");
    expect(await peer.sync()).toMatchObject({ pending: false, cursor: 1 });
  });
  // Each case owns a remote vault and its local CLI processes. Only the
  // server and login are shared. The case still drives its own sync order.
  it.concurrent.for(sharedScenarios)("shared sync / $name", async (scenario, context) => {
    await run(scenario, await newVault(context));
    recordPass("native-" + runtime, scenario.name);
  });
});
