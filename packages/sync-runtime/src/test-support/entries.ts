import { queryEntries as query, runEntryOp as run } from "../bindings.js";
import type { EntryQueryInput, EntryOp, SyncEntryTables } from "../store/ports";
import type {
  CachedSyncBlobRow,
  LocalSyncEntryRow,
  MarkEntryDirtyOptions,
  PendingMutationBlockedReason,
  PendingMutationRow,
  RemoteSyncEntryRow,
  SyncEntryRow,
  SyncEntryStateRow,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
} from "../store/records";

/*
 * Entry operations that only tests call. Production code reaches these
 * operations through Rust, so stores do not expose them.
 */

async function queryEntries<T>(tables: SyncEntryTables, input: EntryQueryInput): Promise<T> {
  return query(tables, input) as Promise<T>;
}

async function runEntryOp(tables: SyncEntryTables, op: EntryOp, blobs: readonly (CachedSyncBlobRow | null)[] = []) {
  return run(tables, op, blobs);
}

export async function applyRemoteState(tables: SyncEntryTables, entry: RemoteSyncEntryRow): Promise<void> {
  await runEntryOp(tables, { applyRemote: entry });
}

export async function applyLocalState(tables: SyncEntryTables, entry: LocalSyncEntryRow): Promise<void> {
  await runEntryOp(tables, { applyLocal: entry });
}

export function getRemoteStateById(tables: SyncEntryTables, entryId: string): Promise<RemoteSyncEntryRow | null> {
  return queryEntries(tables, { remote: entryId });
}

export function listRemoteStates(tables: SyncEntryTables): Promise<RemoteSyncEntryRow[]> {
  return queryEntries(tables, "remotes");
}

export async function clearRemoteState(tables: SyncEntryTables, entryId: string): Promise<void> {
  await runEntryOp(tables, { clearRemote: entryId });
}

export function getLocalStateById(tables: SyncEntryTables, entryId: string): Promise<LocalSyncEntryRow | null> {
  return queryEntries(tables, { local: entryId });
}

export function getLocalStateByPath(tables: SyncEntryTables, path: string): Promise<LocalSyncEntryRow | null> {
  return queryEntries(tables, { localAt: path });
}

export function listLocalStates(tables: SyncEntryTables): Promise<LocalSyncEntryRow[]> {
  return queryEntries(tables, "locals");
}

export async function clearLocalState(tables: SyncEntryTables, entryId: string): Promise<void> {
  await runEntryOp(tables, { clearLocal: entryId });
}

export async function deleteEntry(tables: SyncEntryTables, entryId: string): Promise<void> {
  await runEntryOp(tables, { delete: entryId });
}

export async function markEntryDirty(
  tables: SyncEntryTables, mutation: PendingMutationRow, options: MarkEntryDirtyOptions = {},
): Promise<void> {
  await runEntryOp(tables, { markDirty: { mutation, requireBaseBlob: !!options.requireBaseBlob } });
}

export function listReconcileEntryStates(tables: SyncEntryTables): Promise<SyncReconcileEntryState[]> {
  return queryEntries(tables, "reconcileStates");
}

export async function ensureEntry(tables: SyncEntryTables, entryId: string): Promise<void> {
  await runEntryOp(tables, { ensure: entryId });
}

export function getRemoteStateByPath(tables: SyncEntryTables, path: string): Promise<RemoteSyncEntryRow | null> {
  return queryEntries(tables, { remoteAt: path });
}

export function getEntryStateById(tables: SyncEntryTables, entryId: string): Promise<SyncEntryStateRow | null> {
  return queryEntries(tables, { state: entryId });
}

export function listEntries(tables: SyncEntryTables): Promise<SyncEntryRow[]> {
  return queryEntries(tables, "entries");
}

export async function getOrCreateEntryId(tables: SyncEntryTables, path: string): Promise<string> {
  const entry = await queryEntries<SyncEntryRow | null>(tables, { entryAt: path });
  return entry?.entryId ?? crypto.randomUUID();
}

/** Queues or replaces the entry's pending mutation. */
export const replaceDirtyEntry = markEntryDirty;

export async function unblockDirtyEntriesByReason(
  tables: SyncEntryTables, reason: PendingMutationBlockedReason,
): Promise<void> {
  await runEntryOp(tables, { unblock: reason });
}

export async function clearDirtyEntryByMutationId(tables: SyncEntryTables, mutationId: string): Promise<void> {
  await runEntryOp(tables, { clearMutation: mutationId });
}

export async function markEntryClean(tables: SyncEntryTables, entryId: string): Promise<void> {
  await runEntryOp(tables, { markClean: entryId });
}

export async function applyReconcileEntryUpdates(
  tables: SyncEntryTables, updates: SyncReconcileEntryUpdate[],
): Promise<void> {
  if (updates.length) await runEntryOp(tables, { reconcile: updates });
}

export function readPushEntries(tables: SyncEntryTables, ids: string[]): Promise<(SyncEntryStateRow | null)[]> {
  return queryEntries(tables, { states: ids });
}

export interface PushEntryWrite {
  expected: SyncEntryStateRow | null;
  next: SyncEntryStateRow;
  blob: CachedSyncBlobRow | null;
}

/** Atomically checks every snapshot and writes the entries and blobs. False without writing on mismatch. */
export function commitPushEntries(tables: SyncEntryTables, writes: readonly PushEntryWrite[]): Promise<boolean> {
  const op = writes.map(({ expected, next, blob }) => ({ expected, next, blob: !!blob }));
  return runEntryOp(tables, { commitPush: op }, writes.map(write => write.blob));
}
