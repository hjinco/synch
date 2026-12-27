import { createHash } from "node:crypto";
import { expect } from "bun:test";
import type { EntryRecord, SyncStore } from "@synch/sync-runtime/store";

/** A commit must refer to the same bytes and mutation as the durable row. */
export function expectSubmittedUpload(row: EntryRecord, protocol: "v2" | "v3") {
  expect(row.pendingMutationId).toBeTruthy();
  expect(row.pendingStatus).toBe("pending");
  expect(row.pendingHash).toBe(row.localHash);
  expect(row).not.toHaveProperty("queuedV2MutationId");
  expect(row).not.toHaveProperty("queuedBlockMutationId");
  if (protocol === "v3") {
    expect(row).toHaveProperty("uploadCommitMutationId", row.pendingMutationId);
    expect(row.pendingV3).toEqual(row.localV3);
  } else {
    expect(row).not.toHaveProperty("uploadCommitMutationId");
    expect(row.pendingBlobId).toBe(row.localBlobId);
  }
}

/** Detached data only. Assertions have no device, transport or sync command. */
export interface ReplicaObservation {
  name: string;
  cursor: number;
  pending: boolean;
  recovering: boolean;
  inFlight?: boolean;
  files: ReadonlyMap<string, Buffer>;
  entries: readonly { path: string; id: string; hash: string | null; legacy?: boolean }[];
  index?: ReadonlyMap<string, string | null>;
}

type ReadStore = Pick<SyncStore, "getCursor" | "readEntries" | "fileWriteJournal" | "deferredFiles">;

/** Observe the persisted index independently of the vault and the path lookup.
 * Tombstones may retain a name, but only a visible local path owns a file. */
export async function observeStore(
  name: string, store: ReadStore, files: ReplicaObservation["files"],
  owner: (path: string) => Promise<string | null>,
): Promise<ReplicaObservation> {
  const cursor = await store.getCursor();
  const [rows] = await store.readEntries(["all"]);
  const entries = rows.flatMap(row => row.localPathKey == null ? [] : [{
    path: row.localPathKey, id: row.entryId, hash: row.localHash, legacy: !row.localV3,
  }]);
  const pending = rows.some(row => row.pendingStatus != null);
  const recovering = rows.some(row => row.remoteKnown && row.remoteV3 && row.remoteRevision > row.baseRevision)
    || (await store.fileWriteJournal.listEntryIds()).length > 0
    || ((await store.deferredFiles?.list())?.length ?? 0) > 0;
  const index = new Map(await Promise.all([...files.keys()].map(async path => [path, await owner(path)] as const)));
  if (cursor !== await store.getCursor()) throw new Error(`${name}: cursor changed during observation`);
  return { name, cursor, pending, recovering, files, entries, index };
}

export function checkedReplica(replica: ReplicaObservation, conflictCopies?: ReadonlySet<string>) {
  const { name, cursor, files, entries, index } = replica;
  const unfinished = [
    replica.pending && "pending mutations", replica.recovering && "recovery", replica.inFlight && "in-flight work",
  ].filter(Boolean);
  if (unfinished.length) throw new Error(`${name}: unfinished sync at cursor ${cursor} (${unfinished.join(", ")})`);
  const ids = new Map<string, string>();
  const owners = new Set<string>();
  for (const { path, id, hash, legacy } of entries) {
    const bytes = files.get(path);
    if (!bytes || ids.has(path) || (index && index.get(path) !== id)) {
      throw new Error(`${name}: unexpected local entry at ${path}`);
    }
    if (!id || owners.has(id)) throw new Error(`${name}: missing or reused identity at ${path}`);
    if ((!legacy || hash != null) && createHash("sha256").update(bytes).digest("hex") !== hash) {
      throw new Error(`${name}: stale file contents at ${path}`);
    }
    ids.set(path, id);
    owners.add(id);
  }
  for (const path of files.keys()) {
    if (ids.has(path)) continue;
    // Legacy conflict copies can be device-local during a stability check.
    if (conflictCopies?.has(path) && index?.get(path) === null) continue;
    throw new Error(`${name}: missing local entry at ${path}`);
  }
  return { cursor, files, ids };
}

/** Compare each replica with the fixture as well as its peers. */
export function expectReplicas(
  replicas: readonly ReplicaObservation[], expected: ReplicaObservation["files"], cursor?: number,
) {
  if (!replicas.length) throw new Error("Expected at least one replica");
  const target = cursor ?? replicas[0].cursor;
  const paths = [...expected.keys()].sort();
  function check(replica: ReplicaObservation) {
    const state = checkedReplica(replica);
    expect(state.cursor, replica.name).toBe(target);
    expect([...state.files.keys()].sort(), replica.name).toEqual(paths);
    for (const [path, bytes] of expected) expect(state.files.get(path), `${replica.name}: ${path}`).toEqual(bytes);
    return state.ids;
  }
  const ids = check(replicas[0]);
  for (const replica of replicas.slice(1)) expect(check(replica), replica.name).toEqual(ids);
  return ids;
}
