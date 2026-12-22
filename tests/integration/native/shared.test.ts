import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { recordPass } from "../../harness/coverage";
import { executeActions, expectIdentities, sharedScenarios } from "../../harness/scenarios";
import type { Scenario } from "../../harness/scenario-schema";
import { testRuntimes } from "../../harness/server";
import { cli } from "../adaptive/cli";

type Peer = Awaited<ReturnType<typeof cli>>;
type State = { cursor: number; ids: Record<string, string>; pending: boolean; uploads: number; commits: number };

function file(peer: Peer, path: string) {
  if (path.split(/[/\\]/).some(part => !part || [".", "..", ".synch"].includes(part) || part.includes(":"))) {
    throw new Error("Invalid fixture path: " + path);
  }
  return join(peer.vault, path);
}

async function save(peer: Peer, { path, content }: Scenario["initial"][number]) {
  const dest = file(peer, path);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, typeof content === "string" ? content : Uint8Array.from(content));
}

async function move(peer: Peer, from: string, to: string) {
  const dest = file(peer, to);
  await mkdir(dirname(dest), { recursive: true });
  if ((await readdir(dirname(dest))).includes(basename(dest))) {
    throw new Error("Occupied destination: " + to);
  }
  await rename(file(peer, from), dest);
}

async function snapshot(peer: Peer) {
  const paths: string[] = [];
  async function visit(prefix: string) {
    for (const entry of await readdir(join(peer.vault, prefix), { withFileTypes: true })) {
      if (!prefix && [".synch", ".trash"].includes(entry.name)) continue;
      if (entry.isDirectory()) await visit(prefix + entry.name + "/");
      else paths.push(prefix + entry.name);
    }
  }
  await visit("");
  const files = new Map<string, Buffer>();
  for (const path of paths.sort()) files.set(path, await readFile(file(peer, path)));
  return files;
}

async function checkFiles(peer: Peer, files: Scenario["initial"]) {
  const actual = await snapshot(peer);
  expect([...actual.keys()]).toEqual(files.map(f => f.path).sort());
  for (const { path, content } of files) expect(actual.get(path), path).toEqual(Buffer.from(content));
}

async function quiet(peer: Peer, command: "sync" | "pull", cursor: number): Promise<State> {
  const state = peer.report(await peer.command([command]));
  expect(state).toMatchObject({ cursor, pending: false, uploads: 0, commits: 0 });
  return state;
}

async function run(s: Scenario, connect: () => Promise<Peer>) {
  const peers = new Map<string, Peer>();
  for (const name of s.devices) peers.set(name, await connect());
  const all = [...peers.values()];
  const [a] = all;
  for (const entry of s.initial) await save(a, entry);
  const seed: State = await a.sync();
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

  const baselines = new Map(all.map(peer => [peer, {
    cursor: seed.cursor, files: new Map<string, Buffer>(s.initial.map(f => [f.path, Buffer.from(f.content)])),
  }]));
  async function published(peer: Peer, state: State) {
    expect(state.pending).toBe(false);
    const files = await snapshot(peer);
    expect(Object.keys(state.ids).sort()).toEqual([...files.keys()]);
    baselines.set(peer, { cursor: state.cursor, files });
  }
  // A one-shot sync can finish other downloads before reaching the requested
  // transfer. Preserve unsent local edits when refreshing the clean baseline.
  async function observeProgress(peer: Peer, before: Map<string, Buffer>, cursor: number) {
    const baseline = baselines.get(peer)!;
    const current = await snapshot(peer);
    for (const path of before.keys()) if (!current.has(path)) baseline.files.delete(path);
    for (const [path, bytes] of current) {
      if (!before.get(path)?.equals(bytes)) baseline.files.set(path, bytes);
    }
    baseline.cursor = cursor;
    return current;
  }
  await executeActions(s, async action => {
    const peer = peers.get(action.device)!;
    const baseline = baselines.get(peer)!;
    switch (action.op) {
      case "write":
      case "writeUnnoticed":
        await save(peer, action);
        break;
      case "delete":
        await rm(file(peer, action.path));
        break;
      case "rename": {
        await move(peer, action.from, action.to);
        // Persist the move before a later save can reuse its old path.
        const stats = await peer.offlineScan();
        expect(stats).toMatchObject({ uploads: 0, commits: 0, cursor: baseline.cursor });
        break;
      }
      case "reopen": {
        // The offline process exits. The next command reopens its SQLite store.
        const draft = await snapshot(peer);
        const pending = draft.size !== baseline.files.size ||
          [...baseline.files].some(([name, bytes]) => !draft.get(name)?.equals(bytes));
        expect(await peer.offlineScan()).toMatchObject({ uploads: 0, commits: 0, cursor: baseline.cursor, pending });
        expect(await peer.command(["status"])).toContain("Pending local changes: " + (pending ? "yes" : "no"));
        break;
      }
      case "publish": await published(peer, await peer.sync()); break;
      case "renameDuringTransfer":
      case "deleteDuringTransfer": {
        let disk = await snapshot(peer);
        const state: State = await peer.during(action.transfer, async cursor => {
          await observeProgress(peer, disk, cursor);
          if (action.op === "renameDuringTransfer") await move(peer, action.from, action.to);
          else await rm(file(peer, action.path));
          disk = await snapshot(peer);
        });
        // The process had no watcher while the file was moved or removed.
        // Record the disk change before a later action can reuse the name.
        const stats: State = await peer.offlineScan();
        expect(stats).toMatchObject({ uploads: 0, commits: 0, cursor: state.cursor });
        if (stats.pending) await observeProgress(peer, disk, stats.cursor);
        else await published(peer, stats);
        break;
      }
      case "reopenDuringTransfer": {
        let disk = await snapshot(peer);
        await peer.during(action.transfer, async cursor => {
          disk = await observeProgress(peer, disk, cursor);
        }, true);
        expect((await peer.command(["status"])).split("\n")).toContain("Last pulled cursor: " + baseline.cursor);
        expect(await snapshot(peer)).toEqual(disk);
        break;
      }
      case "manualSync": await peer.sync(); break;
      case "loseCommitReply": await peer.command(["sync"], { loseCommit: true }); break;
      default: throw new Error("Unhandled action: " + JSON.stringify(action satisfies never));
    }
  }, async (sender, save) => {
    const peer = peers.get(sender)!;
    await published(peer, await peer.during("commit", save));
  });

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
          const status = await peer.command(["status"]);
          expect(status.split("\n")).toContain("Last pulled cursor: " + cursor);
          expect(status).toContain("Pending local changes: no");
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
  let server: TestServer;
  let session: Awaited<ReturnType<typeof signUpSession>>;
  beforeAll(async () => {
    server = await startServer(runtime);
    session = await signUpSession(server.baseUrl);
  });
  afterAll(async () => server?.close());
  async function newVault() {
    const { cookie, bearer } = session;
    if (!bearer) throw new Error("Missing local test session");
    const vault = await createVault(server.baseUrl, cookie);
    return () => cli(server.baseUrl, bearer, vault.id, false, { shared: true });
  }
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
  for (const scenario of sharedScenarios) {
    it("shared sync / " + scenario.name, async () => {
      await run(scenario, await newVault());
      recordPass("native-" + runtime, scenario.name);
    });
  }
});
