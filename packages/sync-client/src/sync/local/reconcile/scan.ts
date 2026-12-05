import { restoreScanBaselines } from "@synch/sync-engine";
import type { SyncCryptoContext } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type {
  LocalSyncEntryRow,
  PendingMutationRow,
  RemoteSyncEntryRow,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
} from "../../store/records";
import type { DeviceFileExclusion, SyncVaultFile, SyncVaultScanner } from "../../vault/ports";
import { createAliasLookup } from "../../vault/path-aliases";

function readMetadata(crypto: Pick<SyncCryptoContext, "decryptMetadata">, pending: PendingMutationRow) {
  return crypto.decryptMetadata(pending.encryptedMetadata, metadataContextFromPendingMutation(pending));
}

export interface ScanPolicy {
  scanner: SyncVaultScanner;
  shouldSyncPath(path: string): boolean;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: DeviceFileExclusion;
}

type ScanEntry = SyncReconcileEntryState & { deletePath?: string };

// Use one selection decision for the listing, pending mutations and restored
// baselines. Only ambiguous paths need storage checks in the runtime.
function scanDeviceExclusions(deps: ScanPolicy): DeviceFileExclusion {
  const resolve = deps.isExcludedAlias ?? ((path: string) => {
    const excludes = deps.isDeviceFileExcluded;
    if (!excludes || !deps.scanner.lookupFile) return false;
    return deps.scanner.lookupFile(path).then(file => !!file && excludes(file.path));
  });
  const checked = new Map<string, Promise<boolean>>();
  return path => {
    if (deps.isDeviceFileExcluded?.(path)) return true;
    const known = checked.get(path);
    if (known) return known;
    const decision = resolve(path);
    if (typeof decision !== "boolean") checked.set(path, decision);
    return decision;
  };
}

export async function scanKnownEntries(
  deps: ScanPolicy,
  entries: SyncReconcileEntryState[],
  files: Map<string, SyncVaultFile>,
  metadataCrypto: Pick<SyncCryptoContext, "decryptMetadata">,
) {
  const retained: ScanEntry[] = [];
  const cleanupUpdates: SyncReconcileEntryUpdate[] = [];
  const excludedEntryIds: string[] = [];
  const canceledDeletes = new Map<string, string>();
  const clearExcluded = ({ entryId, remote }: SyncReconcileEntryState) => {
    cleanupUpdates.push({ entryId, clearDirty: true, deleteEntry: !remote || remote.revision === 0 });
  };
  const forgetLocal = (entry: SyncReconcileEntryState) => {
    excludedEntryIds.push(entry.entryId);
    clearExcluded(entry);
  };
  const safeEntries: ScanEntry[] = [];
  const excludedMutations: SyncReconcileEntryState[] = [];
  const isExcluded = scanDeviceExclusions(deps);
  for (const path of files.keys()) {
    const decision = isExcluded(path);
    if (typeof decision === "boolean" ? decision : await decision) files.delete(path);
  }

  scan: for (const entry of entries) {
    const { local, dirty, remote } = entry;
    if (local?.deleted && !dirty && remote?.path && !remote.deleted) {
      canceledDeletes.set(entry.entryId, remote.path);
    }
    // Deleted rows have no local path. Their mutation still names the file
    // whose selection may have changed since the delete was queued.
    const mutationPath = dirty && (dirty.op === "delete" || deps.scanner.isExcludedPath || !local?.path)
      ? (await readMetadata(metadataCrypto, dirty)).path
      : undefined;
    if (deps.scanner.isExcludedPath) {
      const paths = [local?.path, entry.remote?.path];
      if (mutationPath) paths.push(mutationPath);
      for (const path of new Set(paths)) {
        if (!path || !await deps.scanner.isExcludedPath(path)) continue;
        // Keep the remote snapshot but exclude the local copy from rename and delete matching.
        forgetLocal(entry);
        continue scan;
      }
    }
    const deletePath = dirty?.op === "delete" ? mutationPath : undefined;
    const path = deletePath ?? local?.path ?? mutationPath;
    if (dirty && path && !files.has(path) && await isExcluded(path)) {
      excludedMutations.push(entry);
    } else if (deletePath && !deps.shouldSyncPath(deletePath)) {
      // Keep the local deletion recorded, but cancel its upload. Re-enabling
      // settings can then restore the remote copy if the file is still absent.
      clearExcluded(entry);
      if (remote?.path && !remote.deleted) canceledDeletes.set(entry.entryId, remote.path);
      continue;
    }
    safeEntries.push(deletePath ? { ...entry, deletePath } : entry);
  }

  const baselines = new Map<string, SyncReconcileEntryUpdate>();
  for (const update of restoreScanBaselines(excludedMutations, safeEntries)) {
    baselines.set(update.entryId, update);
  }
  for (const original of safeEntries) {
    const reset = baselines.get(original.entryId);
    if (reset?.deleteEntry) continue;
    const entry = reset ? { ...original, local: reset.local ?? null, dirty: null, deletePath: undefined } : original;
    const local = entry.local;
    if (!local?.path || local.deleted ||
        (deps.shouldSyncPath(local.path) && (files.has(local.path) || !await isExcluded(local.path)))) {
      retained.push(entry);
      continue;
    }

    // Keep the last synced local state while the device rule is in effect.
    if (entry.dirty || !entry.remote?.revision) clearExcluded(entry);
  }

  const index = await indexScan(retained, files, deps, entry => {
    baselines.delete(entry.entryId);
    forgetLocal(entry);
  });
  return { ...index, cleanupUpdates, excludedEntryIds, baselines, canceledDeletes };
}

async function indexScan(
  entries: ScanEntry[],
  files: Map<string, SyncVaultFile>,
  deps: ScanPolicy,
  exclude: (entry: ScanEntry) => void,
) {
  const localByPath = new Map<string, SyncReconcileEntryState>();
  const remoteById = new Map<string, RemoteSyncEntryRow>();
  const visibleRemoteByPath = new Map<string, RemoteSyncEntryRow>();
  const pendingDeletes = new Map<string, LocalSyncEntryRow>();
  const missing: LocalSyncEntryRow[] = [];
  const renameCandidates = new Map<string, LocalSyncEntryRow[]>();

  const excluded = Symbol("excluded");
  const listedAlias = createAliasLookup(deps.scanner, () => files.keys());
  async function resolvePath(entry: ScanEntry, path: string, aliasFor: typeof listedAlias) {
    // A stale listing can still use the old spelling of a restored file.
    // Check storage before letting that listing replace a pending delete.
    if (!deps.scanner.lookupFile) return files.has(path) ? path : undefined;
    if (!deps.shouldSyncPath(path) || deps.isDeviceFileExcluded?.(path)) return;
    const file = await deps.scanner.lookupFile(path);
    if (file?.path !== path) files.delete(path);
    // A folder may have changed spelling since selection. Keep its baseline.
    if (!file) return await deps.isExcludedAlias?.(path) ? excluded : undefined;
    if (deps.isDeviceFileExcluded?.(file.path)) return excluded;
    // A remote-only row does not establish that an unlisted file was ever
    // synced locally. Only recover a different spelling here.
    if (!entry.local && file.path === path) return;
    if (!deps.shouldSyncPath(file.path) || await deps.scanner.isExcludedPath?.(file.path)) {
      if (entry.local || entry.dirty) exclude(entry);
      return excluded;
    }
    if (files.has(file.path)) return file.path;
    const alias = await aliasFor(file.path);
    if (alias && files.delete(alias)) {
      // The listing can lag a rename. Keep its owner, but use the spelling
      // and file metadata that storage just confirmed.
      const owner = localByPath.get(alias);
      if (owner && !localByPath.has(file.path)) localByPath.set(file.path, owner);
    }
    files.set(file.path, file);
    return file.path;
  }

  for (const entry of entries) {
    const { entryId, local, remote } = entry;
    if (local?.path && !local.deleted) localByPath.set(local.path, entry);
    if (remote) remoteById.set(entryId, remote);
    // A file recreated after a canceled delete still belongs to its remote entry.
    const unclaimed = !local || (local.deleted && !entry.dirty);
    if (remote?.path && !remote.deleted && (unclaimed || local?.path === remote.path)) {
      visibleRemoteByPath.set(remote.path, remote);
    }
  }

  for (const entry of entries) {
    const { local } = entry;
    if (!local?.path || local.deleted || files.has(local.path)) continue;
    const path = await resolvePath(entry, local.path, listedAlias);
    if (path === excluded || path === local.path) continue;
    // A confirmed spelling change preserves identity even if the bytes changed.
    // An exact owner takes precedence when another entry already reused the path.
    if (path && !localByPath.has(path)) {
      localByPath.set(path, entry);
      continue;
    }
    missing.push(local);
    if (!local.hash) continue;
    const bucket = renameCandidates.get(local.hash) ?? [];
    bucket.push(local);
    renameCandidates.set(local.hash, bucket);
  }

  // Build the alias index after recovering unlisted live owners. A pending
  // deletion must never claim a replacement through another spelling.
  const liveAlias = createAliasLookup(deps.scanner, () => files.keys());
  for (const entry of entries) {
    if (!entry.deletePath || !entry.local || localByPath.has(entry.deletePath)) continue;
    const path = await resolvePath(entry, entry.deletePath, liveAlias);
    if (path && path !== excluded && !localByPath.has(path)) pendingDeletes.set(path, entry.local);
  }

  // Exclusion clears the local row. Recover its identity only when storage
  // confirms the remote spelling still addresses this file. Exact owners win.
  for (const entry of entries) {
    const { remote } = entry;
    if (entry.local || entry.dirty || !remote?.path || remote.deleted || localByPath.has(remote.path)) continue;
    const path = await resolvePath(entry, remote.path, liveAlias);
    if (path && path !== excluded && !visibleRemoteByPath.has(path)) visibleRemoteByPath.set(path, remote);
  }

  return { localByPath, remoteById, visibleRemoteByPath, pendingDeletes, missing, renameCandidates };
}

export interface ReconcileHashInput {
  file: SyncVaultFile;
  existing: LocalSyncEntryRow | null;
  needsUpsert: boolean;
}
