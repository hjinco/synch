import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect } from "bun:test";
import { checkedReplica } from "../observations";
import type { Scenario } from "../../contracts/typescript/schema";
import { fixtureFiles, type TestDevice } from "../../contracts/typescript/runner";
import type { cli } from "./cli";

export type Peer = Awaited<ReturnType<typeof cli>>;
export type NativeState = { cursor: number; ids: Record<string, string>; pending: boolean; uploads: number; commits: number };

function file(peer: Peer, path: string) {
  if (path.split(/[/\\]/).some(part => !part || [".", "..", ".synch"].includes(part) || part.includes(":"))) {
    throw new Error("Invalid fixture path: " + path);
  }
  return join(peer.vault, path);
}

export async function save(peer: Peer, path: string, bytes: Uint8Array) {
  const dest = file(peer, path);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, bytes);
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

export async function observeNative(peer: Peer, name = "native") {
  return { name, ...await peer.inspect(), files: await snapshot(peer) };
}

export async function quiet(peer: Peer, command: "sync" | "pull", cursor: number): Promise<NativeState> {
  const state = peer.report(await peer.command([command]));
  expect(state).toMatchObject({ cursor, pending: false, uploads: 0, commits: 0 });
  return state;
}

/** A one-shot process ends before a later editor can publish. Catch up only
 * on those revisions. An up-to-date cursor must stand on its own. */
export async function catchUp(peer: Peer, { known, target }: { known: number; target: number }) {
  const current = checkedReplica(await observeNative(peer));
  if (current.cursor < known) {
    throw new Error(`Native sync missed a prior revision: expected at least ${known}, got ${current.cursor}`);
  }
  if (current.cursor < target) await quiet(peer, "pull", target);
}

/** Each CLI invocation reopens the same vault. Track the last clean disk
 * separately so an interrupted transfer cannot silently discard a draft. */
export function nativeDevice(peer: Peer, initial: Scenario["initial"], cursor: number): TestDevice {
  let baseline = { cursor, files: fixtureFiles(initial) };
  async function published(state: NativeState) {
    expect(state.pending).toBe(false);
    const files = await snapshot(peer);
    expect(Object.keys(state.ids).sort()).toEqual([...files.keys()]);
    baseline = { cursor: state.cursor, files };
  }
  // Earlier downloads in this command may have completed before the pause.
  async function observeProgress(before: Map<string, Buffer>, cursor: number) {
    const current = await snapshot(peer);
    for (const path of before.keys()) if (!current.has(path)) baseline.files.delete(path);
    for (const [path, bytes] of current) {
      if (!before.get(path)?.equals(bytes)) baseline.files.set(path, bytes);
    }
    baseline.cursor = cursor;
    return current;
  }
  const write = (path: string, bytes: Uint8Array) => save(peer, path, bytes);
  const remove = (path: string) => rm(file(peer, path));
  return {
    write,
    writeUnnoticed: write, // The automatic case withholds the writer's watcher.
    remove,
    async rename(from, to) {
      await move(peer, from, to);
      // Persist the move before a later save can reuse its old path.
      expect(await peer.offlineScan()).toMatchObject({ uploads: 0, commits: 0, cursor: baseline.cursor });
    },
    async reopen() {
      const draft = await snapshot(peer);
      const pending = draft.size !== baseline.files.size ||
        [...baseline.files].some(([name, bytes]) => !draft.get(name)?.equals(bytes));
      expect(await peer.offlineScan()).toMatchObject({ uploads: 0, commits: 0, cursor: baseline.cursor, pending });
      // A separate CLI invocation only sees durable moves and deletes.
      const stored = await peer.inspect();
      expect(stored.cursor).toBe(baseline.cursor);
      if (!pending) expect(stored.pending).toBe(false);
      expect(await snapshot(peer)).toEqual(draft);
    },
    async manualSync() { await peer.sync(); },
    transfers: {
      async publish() { await published(await peer.sync()); },
      async loseCommitReply() { await peer.command(["sync"], { loseCommit: true }); },
      async duringCommit(save) { await published(await peer.during("commit", save)); },
      async duringTransfer(transfer, edit) {
        let disk = await snapshot(peer);
        const state: NativeState = await peer.during(transfer, async cursor => {
          const source = await observeProgress(disk, cursor);
          // With no watcher the pending upload publishes this version. The
          // next scan must compare the later disk edit against that revision.
          if (transfer === "upload") baseline.files = source;
          await edit({ rename: (from, to) => move(peer, from, to), remove });
          disk = await snapshot(peer);
        });
        if (transfer === "upload") expect(state.cursor).toBe(baseline.cursor + 1);
        // Record unwatched changes before another action can reuse a name.
        const stats: NativeState = await peer.offlineScan();
        expect(stats).toMatchObject({ uploads: 0, commits: 0, cursor: state.cursor });
        if (stats.pending) await observeProgress(disk, stats.cursor);
        else await published(stats);
      },
      async reopenDuringTransfer(transfer) {
        let disk = await snapshot(peer);
        await peer.during(transfer, async cursor => {
          disk = await observeProgress(disk, cursor);
        }, true);
        expect((await peer.inspect()).cursor).toBe(baseline.cursor);
        expect(await snapshot(peer)).toEqual(disk);
      },
    },
  };
}
