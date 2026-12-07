import { runPlan, wasmRuntime } from "../../wasm/runtime";
import { flag, index, list, record } from "../../wasm/values";
import type { SyncContentRuntimeDeps } from "../../content/content-runtime";
import type { SyncCryptoContext } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type {
  LocalSyncEntryRow,
  PendingMutationRow,
  RemoteSyncEntryRow,
  SyncReconcileEntryState,
  SyncReconcileEntryUpdate,
} from "../../store/records";
import type { SyncReconcileStore } from "../../store/ports";
import type { DeviceFileExclusion, SyncVaultFile, SyncVaultScanner } from "../../vault/ports";
import { createAliasLookup } from "../../vault/path-aliases";

const DEFAULT_HASH_CONCURRENCY = 8;
// Bound transient JSON and Wasm allocations even when most of the vault is unchanged.
const SCAN_BATCH_SIZE = 500;

function readMetadata(crypto: Pick<SyncCryptoContext, "decryptMetadata">, pending: PendingMutationRow) {
  return crypto.decryptMetadata(pending.encryptedMetadata, metadataContextFromPendingMutation(pending));
}

export interface ScanPolicy extends SyncContentRuntimeDeps {
  hashConcurrency?: number;
  scanner: SyncVaultScanner;
  shouldSyncPath(path: string): boolean;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: DeviceFileExclusion;
}

export type VaultScan = Awaited<ReturnType<typeof collectScan>>;

export async function collectScan(
  deps: ScanPolicy,
  store: SyncReconcileStore,
  metadataCrypto: Pick<SyncCryptoContext, "decryptMetadata">,
) {
  const files = new Map<string, SyncVaultFile>();
  for (const file of await deps.scanner.listFiles()) files.set(file.path, file);
  const snapshot = await store.listReconcileEntryStates();
  const state = await scanKnownEntries(deps, snapshot, files, metadataCrypto);
  const { localByPath, pendingDeletes, remoteById, visibleRemoteByPath } = state;
  const candidate = ({ path, mtime, size }: SyncVaultFile) => {
    const tracked = localByPath.get(path);
    const existing = tracked?.local ?? pendingDeletes.get(path) ?? null;
    const base = existing ? remoteById.get(existing.entryId) : visibleRemoteByPath.get(path);
    return { path, stat: { mtime, size }, existing, base: base ?? null, pendingDelete: tracked?.dirty?.op === "delete" };
  };
  const missing = state.missing.map(local => ({ local, base: remoteById.get(local.entryId) ?? null }));
  const { ReconcileRun } = wasmRuntime();
  const run = new ReconcileRun(JSON.stringify(missing));
  try {
    const listed = [...files.values()];
    const requested: ReturnType<typeof candidate>[] = [];
    for (let offset = 0; offset < listed.length; offset += SCAN_BATCH_SIZE) {
      const batch = listed.slice(offset, offset + SCAN_BATCH_SIZE).map(candidate);
      for (const i of run.addFiles(JSON.stringify(batch))) requested.push(batch[index(i, batch.length)]);
    }
    const hashed = await mapWithConcurrency(requested, deps.hashConcurrency ?? DEFAULT_HASH_CONCURRENCY, async item => {
      const file = files.get(item.path)!;
      const hash = await deps.contentRuntime.hashFile(file.path, file.size, () => file.readBytes());
      return { ...item, hash };
    });
    const actions = list(JSON.parse(run.plan(JSON.stringify(hashed.map(file => file.hash)))));
    const { cleanupUpdates, baselines, excludedEntryIds, canceledDeletes } = state;
    return { files, snapshot, localByPath, hashed, missing, actions, cleanupUpdates, baselines, excludedEntryIds, canceledDeletes };
  } finally {
    run.free();
  }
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

async function scanKnownEntries(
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
  const excludedMutations = new Set<string>();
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
      excludedMutations.add(entry.entryId);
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
  if (excludedMutations.size) {
    const baselineEntries = safeEntries.map(({ entryId, local, remote }) => ({
      entryId, local, remote, excluded: excludedMutations.has(entryId),
    }));
    for (const value of list(runPlan("restoreScanBaselines", baselineEntries))) {
      const action = record(value);
      const { entryId, remote } = baselineEntries[index(action.index, baselineEntries.length)];
      if (flag(action.deleteEntry)) {
        baselines.set(entryId, { entryId, deleteEntry: true });
      } else {
        if (!remote) throw new Error("Missing remote scan baseline");
        const { path, blobId, hash, deleted, updatedAt } = remote;
        baselines.set(entryId, { entryId, clearDirty: true, local: {
          entryId, path, blobId, hash, deleted, updatedAt, localMtime: null, localSize: null,
        } });
      }
    }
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

  const indexed = await indexScan(retained, files, deps, entry => {
    baselines.delete(entry.entryId);
    forgetLocal(entry);
  });
  return { ...indexed, cleanupUpdates, excludedEntryIds, baselines, canceledDeletes };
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

  return { localByPath, remoteById, visibleRemoteByPath, pendingDeletes, missing };
}

async function mapWithConcurrency<T, U>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<U>,
): Promise<U[]> {
  if (items.length === 0) {
    return [];
  }

  const results = new Array<U>(items.length);
  let nextIndex = 0;
  let firstError: unknown = null;
  const normalizedConcurrency = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const workerCount = Math.max(1, Math.min(normalizedConcurrency, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length && !firstError) {
        const index = nextIndex;
        nextIndex += 1;
        try {
          results[index] = await mapper(items[index]);
        } catch (error) {
          firstError = firstError ?? error;
        }
      }
    }),
  );

  if (firstError) {
    throw firstError instanceof Error
      ? firstError
      : new Error(typeof firstError === "string" ? firstError : "Concurrent operation failed");
  }

  return results;
}
