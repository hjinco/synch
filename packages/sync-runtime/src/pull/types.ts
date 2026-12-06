import type { SyncedEntryMetadata } from "@synch/sync-engine";
import type { PullConflictEvent } from "../conflict/events";
export { type PullConflictEvent } from "../conflict/events";
import type { FileTransferLog } from "../diagnostics/file-transfer";
import type { HashedBytes } from "../content/content";
import type { RemoteEntryState } from "../remote/changes";
import type { PendingMutationRow, SyncEntryRow, TextMergeIntent } from "../store/records";

// Group preparation is byte-budgeted; retain a separate work/network cap for
// small files and legacy servers that do not advertise encrypted blob sizes.
export const DEFAULT_PREPARE_CONCURRENCY = 10;

export type PullMode = "bidirectional" | "read-only";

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
  event: PullConflictEvent;
  conflictBytes: Uint8Array | null;
};

export type PreparedPendingConflict =
  | PreparedConflictCopy
  | { pending: PendingMutationRow; merge: PreparedPendingMerge };

export type PreparedVaultWrite = {
  path: string;
  blob: PreparedEntryBlob;
  action:
    | { kind: "write" }
    | { kind: "journal"; pendingMutationId: string | null; sourceText?: string }
    | Extract<PreparedPendingMerge, { kind: "local" | "remote-text" | "already-present" }>;
};

export function uniqueSyncPaths(
  paths: ReadonlyArray<string | null | undefined>,
): Array<string> {
  return [...new Set(paths.filter((path): path is string => !!path))];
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

export function requireBlobId(state: RemoteEntryState): string {
  if (!state.blobId) {
    throw new Error(`Entry state ${state.entryId}@${state.revision} is missing a blob.`);
  }
  return state.blobId;
}
