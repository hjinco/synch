import { createHash } from "node:crypto";
import { describe, expect, it, vi, type TestContext } from "bun:test";
import { createVault } from "@synch/sync-testkit/account";
import { recordPass } from "../../../contracts/typescript/coverage";
import {
  executeActions,
  expectIdentities,
  fileBytes,
  fixtureFiles,
  sharedScenarios,
} from "../../../contracts/typescript/runner";
import type { Scenario } from "../../../contracts/typescript/schema";
import { suiteAccount, testRuntimes } from "../../../harness/server";
import { cli } from "../../../harness/clients/cli";
import { expectReplicas } from "../../../harness/observations";
import {
  catchUp,
  nativeDevice,
  observeNative,
  quiet,
  save,
  type NativeState,
  type Peer,
} from "../../../harness/clients/native-device";

async function run(s: Scenario, connect: () => Promise<Peer>) {
  const peers = new Map<string, Peer>();
  for (const name of s.devices) peers.set(name, await connect());
  const all = [...peers.values()];
  const [a] = all;
  for (const entry of s.initial) await save(a, entry.path, fileBytes(entry.content));
  const seed: NativeState = await a.sync();
  expect(seed.pending).toBe(false);
  for (const peer of all.slice(1))
    expect((await quiet(peer, "pull", seed.cursor)).ids).toEqual(seed.ids);
  const observe = () => Promise.all([...peers].map(([name, peer]) => observeNative(peer, name)));
  const initial = expectReplicas(await observe(), fixtureFiles(s.initial), seed.cursor);
  expect(Object.fromEntries(initial)).toEqual(seed.ids);
  const cursor = seed.cursor + s.changes;
  const stops = [];
  if (s.sync === "automatic") {
    // Withhold the writer's watcher for an unnoticed save. The receiving
    // client still needs a real socket notification to catch up.
    const first = s.actions[0];
    for (const peer of all) {
      if (first.op !== "writeUnnoticed" || peer !== peers.get(first.device))
        stops.push(await peer.watch());
    }
  }

  await executeActions(
    s,
    new Map([...peers].map(([name, peer]) => [name, nativeDevice(peer, s.initial, seed.cursor)])),
  );
  const expected = fixtureFiles(s.expected);
  async function checkOutcome() {
    const ids = expectReplicas(await observe(), expected, cursor);
    expectIdentities(s, initial, ids);
    return ids;
  }

  let ids: Map<string, string>;
  if (s.sync === "automatic") {
    // Require convergence while the watchers are still live. Neither a pull
    // nor the shutdown flush may deliver the change under test.
    ids = await vi.waitFor(checkOutcome, { timeout: 15000 });
    for (const stop of stops) await stop();
    expect(await checkOutcome()).toEqual(ids);
  } else {
    // Actions such as publish and writeDuringCommit can advance the server
    // before the first command. Each round must see every earlier revision.
    const prior = await Promise.all(all.map((peer) => peer.inspect()));
    let known = Math.max(seed.cursor, ...prior.map((state) => state.cursor));
    const rounds = s.sync === "together" ? [all] : s.sync.map((name) => [peers.get(name)!]);
    const required = new Map<Peer, number>();
    for (const round of rounds) {
      for (const peer of round) required.set(peer, known);
      const states: NativeState[] = await Promise.all(round.map((peer) => peer.sync()));
      known = Math.max(known, ...states.map((state) => state.cursor));
    }
    // The last ordered publisher must already be at the target.
    if (Array.isArray(s.sync)) required.set(rounds.at(-1)![0], cursor);
    for (const [peer, minimum] of required) await catchUp(peer, { known: minimum, target: cursor });
    ids = await checkOutcome();
  }

  const fresh = await connect();
  const reference = Object.fromEntries(ids);
  expect((await quiet(fresh, "pull", cursor)).ids).toEqual(reference);
  expect(expectReplicas([await observeNative(fresh, "fresh")], expected, cursor)).toEqual(ids);
  for (const peer of [...all, fresh]) {
    expect((await quiet(peer, "sync", cursor)).ids).toEqual(reference);
  }
  expect(
    expectReplicas([...(await observe()), await observeNative(fresh, "fresh")], expected, cursor),
  ).toEqual(ids);
}

describe.each(testRuntimes())("native sync (%s)", (runtime) => {
  const account = suiteAccount(runtime);
  async function newVault(context?: TestContext) {
    const { baseUrl, cookie, bearer } = account();
    if (!bearer) throw new Error("Missing local test session");
    const vault = await createVault(baseUrl, cookie);
    return () => cli(baseUrl, bearer, vault.id, false, { shared: true, context });
  }
  it.runIf(runtime === "self-host")(
    "observes committed files without scanning or transferring a draft",
    async () => {
      const connect = await newVault();
      const writer = await connect();
      const reader = await connect();
      const hash = (text: string) => createHash("sha256").update(text).digest("hex");
      await writer.write("note.md", "published");
      const seed: NativeState = await writer.sync();
      const id = seed.ids["note.md"];
      expect(await reader.pull()).toBe(seed.cursor);
      const clean = {
        cursor: seed.cursor,
        pending: false,
        recovering: false,
        entries: [{ path: "note.md", id, hash: hash("published") }],
      };
      expect(await reader.inspect()).toEqual(clean);
      await writer.write("note.md", "draft");
      expect(await writer.inspect()).toEqual(clean);
      const unnoticed = await observeNative(writer);
      expect(() => expectReplicas([unnoticed], unnoticed.files, seed.cursor)).toThrow(
        "stale file contents at note.md",
      );
      expect(await writer.note()).toBe("draft");
      await writer.offlineScan();
      const draft = {
        ...clean,
        pending: true,
        entries: [{ path: "note.md", id, hash: hash("draft") }],
      };
      expect(await writer.inspect()).toEqual(draft);
      await writer.during("upload", async () => {
        expect(await writer.inspect()).toEqual(draft);
        expect(await reader.inspect()).toEqual(clean);
        expect(await reader.note()).toBe("published");
      });
      expect(await reader.inspect()).toEqual(clean);
      const published = (await writer.inspect()).cursor;
      // Model a reader that missed a revision known before its sync command.
      await expect(catchUp(reader, { known: published, target: published })).rejects.toThrow(
        "missed a prior revision",
      );
      expect(await reader.inspect()).toEqual(clean);
      expect(await reader.note()).toBe("published");
      expect(await reader.pull()).toBe(seed.cursor + 1);
      expect(await reader.note()).toBe("draft");
    },
  );
  it.runIf(runtime === "self-host")(
    "requires the selected transfer and closes the paused CLI on edit failure",
    async () => {
      const connect = await newVault();
      const peer = await connect();
      const edit = vi.fn(async () => {});
      await expect(peer.during("download", edit)).rejects.toThrow("Exited before download");
      expect(edit).not.toHaveBeenCalled();
      await peer.write("note.md", "draft");
      const failure = new Error("could not move note");
      await expect(
        peer.during("upload", async () => {
          throw failure;
        }),
      ).rejects.toBe(failure);
      expect(await peer.note()).toBe("draft");
      expect(await peer.sync()).toMatchObject({ pending: false, cursor: 1 });
    },
  );
  // Each case owns a remote vault and its local CLI processes. Only the
  // server and login are shared. The case still drives its own sync order.
  it.concurrent.for(sharedScenarios)("shared sync / $name", async (scenario, context) => {
    await run(scenario, await newVault(context));
    recordPass("native-" + runtime, scenario.name);
  });
});
