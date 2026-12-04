import type { SyncCryptoContext } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type {
  LocalSyncEntryRow,
  RemoteSyncEntryRow,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
} from "../../store/records";
import type { SyncVaultFile, SyncVaultScanner } from "../../vault/ports";
import { restoreScanBaselines } from "./baselines";

export async function filterKnownEntries(
  deps: { scanner: Pick<SyncVaultScanner, "isExcludedPath">; isDeviceFileExcluded?: (path: string) => boolean; shouldSyncPath(path: string): boolean },
  entries: SyncReconcileEntryState[],
  metadataCrypto: Pick<SyncCryptoContext, "decryptMetadata">,
): Promise<{
  retained: SyncReconcileEntryState[];
  cleanupUpdates: SyncReconcileEntryUpdate[];
  excludedEntryIds: string[];
  baselines: Map<string, SyncReconcileEntryUpdate>;
}> {
  const retained: SyncReconcileEntryState[] = [];
  const cleanupUpdates: SyncReconcileEntryUpdate[] = [];
  const excludedEntryIds: string[] = [];
  const safeEntries: SyncReconcileEntryState[] = [];
  const excludedMutations: SyncReconcileEntryState[] = [];

  for (const entry of entries) {
    if (deps.scanner.isExcludedPath) {
      const paths = [entry.local?.path, entry.remote?.path];
      if (entry.dirty) {
        const pending = entry.dirty;
        const metadata = await metadataCrypto.decryptMetadata(
          pending.encryptedMetadata,
          metadataContextFromPendingMutation(pending),
        );
        paths.push(metadata.path);
      }
      let excluded = false;
      for (const path of new Set(paths)) {
        if (path && await deps.scanner.isExcludedPath(path)) {
          excluded = true;
          break;
        }
      }
      if (excluded) {
        // Retain the remote snapshot, but no longer claim a local copy exists.
        // This prevents deletions/rename matching and survives process restarts.
        excludedEntryIds.push(entry.entryId);
        cleanupUpdates.push({ entryId: entry.entryId, clearDirty: true,
          deleteEntry: !entry.remote || entry.remote.revision === 0 });
        continue;
      }
    }
    const local = entry.local;
    if (entry.dirty && deps.isDeviceFileExcluded) {
      const pending = entry.dirty;
      const path = local?.path ?? (await metadataCrypto.decryptMetadata(
        pending.encryptedMetadata,
        metadataContextFromPendingMutation(pending),
      )).path;
      if (deps.isDeviceFileExcluded(path)) {
        excludedMutations.push(entry);
      }
    }
    safeEntries.push(entry);
  }

  const baselines = restoreScanBaselines(excludedMutations, safeEntries);
  for (const original of safeEntries) {
    const reset = baselines.get(original.entryId);
    if (reset?.deleteEntry) continue;
    const entry = reset ? { ...original, local: reset.local ?? null, dirty: null } : original;
    const local = entry.local;
    if (!local?.path || local.deleted || deps.shouldSyncPath(local.path)) {
      retained.push(entry);
      continue;
    }

    cleanupUpdates.push({
      entryId: entry.entryId,
      clearDirty: true,
      deleteEntry: !entry.remote || entry.remote.revision === 0,
    });
  }

  return { retained, cleanupUpdates, excludedEntryIds, baselines };
}

export async function indexPendingDeleteEntriesByPath(
  metadataCrypto: Pick<SyncCryptoContext, "decryptMetadata">,
  entries: SyncReconcileEntryState[],
): Promise<Map<string, LocalSyncEntryRow>> {
  const result = new Map<string, LocalSyncEntryRow>();

  for (const entry of entries) {
    const pending = entry.dirty;
    if (!pending || pending.op !== "delete") {
      continue;
    }

    const metadata = await metadataCrypto.decryptMetadata(
      pending.encryptedMetadata,
      metadataContextFromPendingMutation(pending),
    );
    const pendingEntry = entry.local;
    if (pendingEntry) {
      result.set(metadata.path, pendingEntry);
    }
  }

  return result;
}

export interface ReconcileHashInput {
  file: SyncVaultFile;
  existing: LocalSyncEntryRow | null;
  existingHasPendingDelete: boolean;
  restoredDeletedEntry: LocalSyncEntryRow | null;
}

export function canSkipHash(
  existing: LocalSyncEntryRow | null,
  file: SyncVaultFile,
): boolean {
  return (
    !!existing &&
    !existing.deleted &&
    !!existing.hash &&
    existing.localMtime === file.mtime &&
    existing.localSize === file.size
  );
}

export function takeRenameCandidate(
  candidates: Map<string, LocalSyncEntryRow[]>,
  hash: string,
): LocalSyncEntryRow | null {
  const bucket = candidates.get(hash);
  if (!bucket || bucket.length === 0) {
    return null;
  }

  const match = bucket.shift() ?? null;
  if (bucket.length === 0) {
    candidates.delete(hash);
  }

  return match;
}

export function indexLocalEntriesByPath(
  entries: SyncReconcileEntryState[],
): Map<string, SyncReconcileEntryState> {
  const result = new Map<string, SyncReconcileEntryState>();
  for (const entry of entries) {
    const local = entry.local;
    if (local?.path && !local.deleted) {
      result.set(local.path, entry);
    }
  }
  return result;
}

export function indexRemoteEntriesById(
  entries: SyncReconcileEntryState[],
): Map<string, RemoteSyncEntryRow> {
  const result = new Map<string, RemoteSyncEntryRow>();
  for (const entry of entries) {
    if (entry.remote) {
      result.set(entry.entryId, entry.remote);
    }
  }
  return result;
}

export function indexVisibleRemoteEntriesByPath(
  entries: SyncReconcileEntryState[],
): Map<string, RemoteSyncEntryRow> {
  const result = new Map<string, RemoteSyncEntryRow>();
  for (const entry of entries) {
    const remote = entry.remote;
    if (!remote?.path || remote.deleted) {
      continue;
    }
    if (entry.local && entry.local.path !== remote.path) {
      continue;
    }
    result.set(remote.path, remote);
  }
  return result;
}
