import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { recordPass } from "../../harness/coverage";
import { expectIdentities, sharedScenarios } from "../../harness/scenarios";
import { testRuntimes } from "../../harness/server";
import { cli } from "../adaptive/cli";

type Scenario = typeof sharedScenarios[number];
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

async function checkFiles(peer: Peer, files: Scenario["initial"]) {
  const paths: string[] = [];
  async function visit(prefix: string) {
    for (const entry of await readdir(join(peer.vault, prefix), { withFileTypes: true })) {
      if (!prefix && [".synch", ".trash"].includes(entry.name)) continue;
      if (entry.isDirectory()) await visit(prefix + entry.name + "/");
      else paths.push(prefix + entry.name);
    }
  }
  await visit("");
  expect(paths.sort()).toEqual(files.map(f => f.path).sort());
  for (const { path, content } of files) {
    expect(await readFile(file(peer, path)), path).toEqual(Buffer.from(content));
  }
}

async function quiet(peer: Peer, command: "sync" | "pull", cursor: number): Promise<State> {
  const state = peer.report(await peer.command([command]));
  expect(state).toMatchObject({ cursor, pending: false, uploads: 0, commits: 0 });
  return state;
}

async function run(s: Scenario, connect: () => Promise<Peer>) {
  const a = await connect();
  const b = await connect();
  const peers = { a, b };
  for (const entry of s.initial) await save(a, entry);
  const seed: State = await a.sync();
  expect(seed.pending).toBe(false);
  expect((await quiet(b, "pull", seed.cursor)).ids).toEqual(seed.ids);
  for (const peer of [a, b]) await checkFiles(peer, s.initial);
  const cursor = seed.cursor + s.changes;
  const stops = [];
  if (s.sync === "automatic") {
    // Withhold the writer's watcher for an unnoticed save. The receiving
    // client still needs a real socket notification to catch up.
    const first = s.actions[0];
    for (const peer of [a, b]) {
      if (first.op !== "writeUnnoticed" || peer !== peers[first.device]) stops.push(await peer.watch());
    }
  }

  const drafts = new Map([a, b].map(peer => [peer, new Map(s.initial.map(f => [f.path, Buffer.from(f.content)]))]));
  for (const action of s.actions) {
    const peer = peers[action.device];
    const draft = drafts.get(peer)!;
    switch (action.op) {
      case "write":
      case "writeUnnoticed":
        await save(peer, action);
        draft.set(action.path, Buffer.from(action.content));
        break;
      case "delete":
        await rm(file(peer, action.path));
        draft.delete(action.path);
        break;
      case "rename": {
        const dest = file(peer, action.to);
        await mkdir(dirname(dest), { recursive: true });
        await rename(file(peer, action.from), dest);
        draft.set(action.to, draft.get(action.from)!);
        draft.delete(action.from);
        // Persist the move before a later save can reuse its old path.
        const stats = await peer.offlineScan();
        expect(stats).toMatchObject({ uploads: 0, commits: 0, cursor: seed.cursor });
        break;
      }
      case "reopen": {
        // The offline process exits. The next command reopens its SQLite store.
        const pending = draft.size !== s.initial.length ||
          s.initial.some(f => !draft.get(f.path)?.equals(Buffer.from(f.content)));
        expect(await peer.offlineScan()).toMatchObject({ uploads: 0, commits: 0, cursor: seed.cursor, pending });
        expect(await peer.command(["status"])).toContain("Pending local changes: " + (pending ? "yes" : "no"));
        break;
      }
      case "manualSync": await peer.sync(); break;
      case "loseCommitReply": await peer.command(["sync"], { loseCommit: true }); break;
    }
  }

  switch (s.sync) {
    case "a-first": await a.sync(); await b.sync(); break;
    case "b-first": await b.sync(); await a.sync(); break;
    case "together": await Promise.all([a.sync(), b.sync()]); break;
    case "automatic":
      // No pull, scan or shutdown until both disks show the expected bytes.
      await vi.waitFor(async () => {
        for (const peer of [a, b]) {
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
  for (const peer of [a, b]) {
    states.push(await quiet(peer, "pull", cursor));
    await checkFiles(peer, s.expected);
  }
  const ids = states[0].ids;
  expect(states[1].ids).toEqual(ids);
  expect(Object.keys(ids).sort()).toEqual(s.expected.map(f => f.path).sort());
  expect(new Set(Object.values(ids)).size).toBe(s.expected.length);
  expectIdentities(s, new Map(Object.entries(seed.ids)), new Map(Object.entries(ids)));
  const fresh = await connect();
  expect((await quiet(fresh, "pull", cursor)).ids).toEqual(ids);
  await checkFiles(fresh, s.expected);
  for (const peer of [a, b, fresh]) {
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
  for (const scenario of sharedScenarios) {
    it("shared sync / " + scenario.name, async () => {
      const { cookie, bearer } = session;
      if (!bearer) throw new Error("Missing local test session");
      const vault = await createVault(server.baseUrl, cookie);
      await run(scenario, () => cli(server.baseUrl, bearer, vault.id, false, { shared: true }));
      recordPass("native-" + runtime, scenario.name);
    });
  }
});
