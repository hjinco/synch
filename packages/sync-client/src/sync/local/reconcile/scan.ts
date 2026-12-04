import type { SyncCryptoContext } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type {
  LocalSyncEntryRow,
  PendingMutationRow,
  RemoteSyncEntryRow,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
} from "../../store/records";
import type { SyncVaultFile, SyncVaultScanner } from "../../vault/ports";
import { restoreScanBaselines } from "./baselines";

function readMetadata(crypto: Pick<SyncCryptoContext, "decryptMetadata">, pending: PendingMutationRow) {
  return crypto.decryptMetadata(pending.encryptedMetadata, metadataContextFromPendingMutation(pending));
}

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
  const clearExcluded = ({ entryId, remote }: SyncReconcileEntryState) => {
    cleanupUpdates.push({ entryId, clearDirty: true, deleteEntry: !remote || remote.revision === 0 });
  };
  const safeEntries: SyncReconcileEntryState[] = [];
  const excludedMutations: SyncReconcileEntryState[] = [];

  scan: for (const entry of entries) {
    const { local, dirty } = entry;
    if (deps.scanner.isExcludedPath) {
      const paths = [local?.path, entry.remote?.path];
      if (dirty) paths.push((await readMetadata(metadataCrypto, dirty)).path);
      for (const path of new Set(paths)) {
        if (!path || !await deps.scanner.isExcludedPath(path)) continue;
        // Keep the remote snapshot but exclude the local copy from rename and delete matching.
        excludedEntryIds.push(entry.entryId);
        clearExcluded(entry);
        continue scan;
      }
    }
    if (dirty && deps.isDeviceFileExcluded) {
      const path = local?.path ?? (await readMetadata(metadataCrypto, dirty)).path;
      if (deps.isDeviceFileExcluded(path)) excludedMutations.push(entry);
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

    clearExcluded(entry);
  }

  return { retained, cleanupUpdates, excludedEntryIds, baselines };
}

export async function indexScan(
  metadataCrypto: Pick<SyncCryptoContext, "decryptMetadata">,
  entries: SyncReconcileEntryState[],
  localPaths: ReadonlySet<string>,
) {
  const localByPath = new Map<string, SyncReconcileEntryState>();
  const remoteById = new Map<string, RemoteSyncEntryRow>();
  const visibleRemoteByPath = new Map<string, RemoteSyncEntryRow>();
  const pendingDeletes = new Map<string, LocalSyncEntryRow>();
  const missing: LocalSyncEntryRow[] = [];
  const renameCandidates = new Map<string, LocalSyncEntryRow[]>();

  for (const entry of entries) {
    const { entryId, local, remote, dirty } = entry;
    if (remote) remoteById.set(entryId, remote);
    if (remote?.path && !remote.deleted && (!local || local.path === remote.path)) {
      visibleRemoteByPath.set(remote.path, remote);
    }
    if (dirty?.op === "delete") {
      const metadata = await readMetadata(metadataCrypto, dirty);
      if (local) pendingDeletes.set(metadata.path, local);
    }
    if (!local?.path || local.deleted) continue;
    localByPath.set(local.path, entry);
    if (localPaths.has(local.path)) continue;
    missing.push(local);
    if (!local.hash) continue;
    const bucket = renameCandidates.get(local.hash) ?? [];
    bucket.push(local);
    renameCandidates.set(local.hash, bucket);
  }

  return { localByPath, remoteById, visibleRemoteByPath, pendingDeletes, missing, renameCandidates };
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
