import type { FileTransferLog } from "../diagnostics/file-transfer";
import type { HashedBytes, SyncedEntryMetadata } from "../core/content";
import type { RemoteEntryState } from "../remote/changes";
import type {
  PendingMutationRow,
  SyncEntryRow,
  TextMergeIntent,
} from "../store/store";

// Group preparation is byte-budgeted; retain a separate work/network cap for
// small files and legacy servers that do not advertise encrypted blob sizes.
export const DEFAULT_PREPARE_CONCURRENCY = 10;

export type PullMode = "bidirectional" | "read-only";

export interface PullConflictEvent {
  entryId: string;
  op: "upsert" | "delete";
  reason: "local_pending_mutation" | "remote_path_collision";
  originalPath: string;
  conflictPath: string | null;
}

/** A manifest item whose revision is older than what's already known locally - see the check in `PullManifestPlanner`. */
export interface PullRollbackEvent {
  entryId: string;
  path: string | null;
  localRevision: number;
  remoteRevision: number;
}

export type PullEntryStateManifestItem = {
  state: RemoteEntryState;
  metadata: SyncedEntryMetadata;
  /** Already-applied recovery dependency: compare ownership without replaying it. */
  contextOnly?: boolean;
};

export type PlannedEntryState = {
  state: RemoteEntryState;
  existing: SyncEntryRow | null;
  adoptedLocalEntry: AdoptedLocalEntry | null;
  vaultMove: PlannedVaultMove | null;
  skipVaultWrite: boolean;
  metadata: SyncedEntryMetadata;
  finalPath: string | null;
  hash: string | null;
  pathConflict: PullConflictEvent | null;
  supersededPathOwner: SyncEntryRow | null;
};

export type PlannedVaultMove = {
  kind: "rename" | "alias";
  from: string;
  to: string;
};

export type AdoptedLocalEntry = {
  entry: SyncEntryRow;
  pending: PendingMutationRow;
  hashMatches: boolean;
};

export type PreparedEntryBlob = {
  /** Incoming ciphertext for an uncached file on a non-atomic host. */
  journalCiphertext?: Uint8Array;
  transfer: FileTransferLog;
  plan: PlannedEntryState;
  bytes: Uint8Array;
};

export type PreparedPendingMerge =
  | {
      kind: "local";
      sourceText: string;
      bytes: Uint8Array;
      intent: TextMergeIntent;
    }
  | { kind: "remote-text"; sourceText: string }
  | { kind: "keep-source"; merged: HashedBytes; intent: TextMergeIntent }
  | { kind: "already-present" }
  | { kind: "remote" };

export type PreparedConflictCopy = {
  pending: PendingMutationRow;
  event: PullConflictEvent | null;
  conflictBytes: Uint8Array | null;
};

export type PreparedPendingConflict = PreparedConflictCopy & {
  plan: PlannedEntryState;
  merge: PreparedPendingMerge | null;
};

export type PreparedPathBatch = {
  plans: PlannedEntryState[];
  pathsToRemove: string[];
  blobs: PreparedEntryBlob[];
};

export function uniqueSyncPaths(
  paths: ReadonlyArray<string | null | undefined>,
): Array<string> {
  return [...new Set(paths.filter((path): path is string => !!path))];
}

export function isDeferredByCursorThreshold(
  item: PullEntryStateManifestItem,
  deferredCursorThreshold: number | null,
): boolean {
  return (
    deferredCursorThreshold !== null &&
    item.state.updatedSeq >= deferredCursorThreshold
  );
}

export async function mapWithConcurrency<TInput, TOutput>(
  items: ReadonlyArray<TInput>,
  concurrency: number,
  worker: (item: TInput, index: number) => Promise<TOutput>,
): Promise<TOutput[]> {
  if (items.length === 0) {
    return [];
  }

  const normalizedConcurrency = Number.isFinite(concurrency)
    ? Math.floor(concurrency)
    : 1;
  const workerCount = Math.max(1, Math.min(normalizedConcurrency, items.length));
  const results = new Array<TOutput>(items.length);
  let nextIndex = 0;

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await worker(items[index], index);
      }
    }),
  );

  return results;
}

export function groupPendingConflictsByPlan(
  pendingConflicts: ReadonlyArray<PreparedPendingConflict>,
): Map<PlannedEntryState, PreparedPendingConflict[]> {
  const grouped = new Map<PlannedEntryState, PreparedPendingConflict[]>();
  for (const pendingConflict of pendingConflicts) {
    const conflicts = grouped.get(pendingConflict.plan) ?? [];
    conflicts.push(pendingConflict);
    grouped.set(pendingConflict.plan, conflicts);
  }
  return grouped;
}

export function uniquePendingConflicts(
  pendingConflicts: ReadonlyArray<PreparedPendingConflict>,
): PreparedPendingConflict[] {
  const seen = new Set<string>();
  const unique: PreparedPendingConflict[] = [];
  for (const pendingConflict of pendingConflicts) {
    if (seen.has(pendingConflict.pending.mutationId)) {
      continue;
    }
    seen.add(pendingConflict.pending.mutationId);
    unique.push(pendingConflict);
  }
  return unique;
}

export function pathsToRemoveForPlan(
  plan: PlannedEntryState,
): Array<string | null | undefined> {
  if (plan.state.deleted) {
    // Metadata keeps the entry's historical path, which another entry may now
    // own. Only remove a path still associated with the deleted entry itself.
    return [plan.existing?.deleted ? null : plan.existing?.path];
  }

  if (plan.vaultMove) {
    return [];
  }

  return !plan.existing?.deleted && plan.existing?.path !== plan.finalPath
    ? [plan.existing?.path] : [];
}

export function metadataContextFromRemoteState(state: RemoteEntryState) {
  return {
    entryId: state.entryId,
    revision: state.revision,
    op: state.deleted ? ("delete" as const) : ("upsert" as const),
    blobId: state.blobId,
  };
}

export function requireBlobId(state: RemoteEntryState): string {
  if (!state.blobId) {
    throw new Error(`Entry state ${state.entryId}@${state.revision} is missing a blob.`);
  }
  return state.blobId;
}
