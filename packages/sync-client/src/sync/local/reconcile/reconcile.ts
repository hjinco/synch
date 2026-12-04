import { FileChangedDuringRead } from "../../content/native-files";
import type { SyncContentRuntime, SyncContentRuntimeDeps } from "../../content/content-runtime";
import { createSyncCryptoContext, type SyncCryptoContext } from "../../crypto/crypto";
import { shouldRequireBaseBlob } from "../../conflict/text-merge-policy";
import {
  retrySyncStateWork, SyncStateChangedError,
  syncStateCoordinator,
  type SyncStateSnapshot,
} from "../../state/concurrency/coordinator";
import { localStateForMatchingHash, planServerBackedDelete } from "../../state/entry/local";
import { buildLocalFileUpsert, buildLocalMutation } from "../../state/mutation/build";
import type { SyncVaultScanner } from "../../vault/ports";
import { pathForLocalEdit } from "../mutations/path";
import { applyScan, type SyncLocalReconcileStore } from "./apply";
import {
  canSkipHash,
  filterKnownEntries,
  indexScan,
  type ReconcileHashInput,
} from "./scan";

const DEFAULT_RECONCILE_HASH_CONCURRENCY = 8;

export interface SyncLocalReconcileServiceDeps extends SyncContentRuntimeDeps {
  getSyncStore: () => SyncLocalReconcileStore | null;
  getRemoteVaultKey: () => Uint8Array;
  scanner: SyncVaultScanner;
  shouldSyncPath(path: string): boolean;
  isDeviceFileExcluded?: (path: string) => boolean;
  hashConcurrency?: number;
}

export interface ReconcileOnceResult {
  filesScanned: number;
  filesQueuedForUpsert: number;
  filesQueuedForDelete: number;
}

export class SyncLocalReconcileService {
  private readonly contentRuntime: SyncContentRuntime;

  constructor(private readonly deps: SyncLocalReconcileServiceDeps) {
    this.contentRuntime = deps.contentRuntime;
  }

  async reconcileOnce(checkSelection?: () => void): Promise<ReconcileOnceResult> {
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const remoteVaultKey = this.deps.getRemoteVaultKey();
    const metadataCrypto = createSyncCryptoContext(remoteVaultKey);
    try {
      return await retrySyncStateWork(async () => {
        const snapshot = syncStateCoordinator(store).watch();
        try {
          return await this.reconcileWithMetadataCrypto(store, metadataCrypto, snapshot, checkSelection);
        } catch (error) {
          if (error instanceof FileChangedDuringRead) throw new SyncStateChangedError();
          throw error;
        } finally {
          snapshot.dispose();
        }
      });
    } finally {
      metadataCrypto.dispose();
    }
  }

  private async reconcileWithMetadataCrypto(
    store: SyncLocalReconcileStore,
    metadataCrypto: Pick<SyncCryptoContext, "encryptMetadata" | "decryptMetadata">,
    prepared: SyncStateSnapshot,
    checkSelection?: () => void,
  ): Promise<ReconcileOnceResult> {
    const scannedFiles = await this.deps.scanner.listFiles();
    const excludes = this.deps.isDeviceFileExcluded;
    const localFiles = excludes ? scannedFiles.filter(file => !excludes(file.path)) : scannedFiles;
    const localPaths = new Set<string>();
    for (const file of localFiles) {
      localPaths.add(file.path);
    }
    const snapshot = await store.listReconcileEntryStates();
    const { retained, cleanupUpdates: updates, excludedEntryIds, baselines } = await filterKnownEntries(this.deps, snapshot, metadataCrypto);
    const { localByPath, remoteById, visibleRemoteByPath, pendingDeletes, missing, renameCandidates } =
      await indexScan(metadataCrypto, retained, localPaths);
    const reusedEntryIds = new Set<string>();
    let filesQueuedForUpsert = 0;
    let filesQueuedForDelete = 0;

    const hashInputs: ReconcileHashInput[] = [];
    for (const file of localFiles) {
      const existing = localByPath.get(file.path)?.local ?? null;
      const pendingDeleteEntry = pendingDeletes.get(file.path) ?? null;
      const existingHasPendingDelete =
        !!existing && pendingDeleteEntry?.entryId === existing.entryId;
      const restoredDeletedEntry = existing ? null : pendingDeleteEntry;
      if (!existingHasPendingDelete && canSkipHash(existing, file)) {
        continue;
      }

      hashInputs.push({
        file,
        existing,
        existingHasPendingDelete,
        restoredDeletedEntry,
      });
    }

    const hashedFiles = await mapWithConcurrency(
      hashInputs,
      this.deps.hashConcurrency ?? DEFAULT_RECONCILE_HASH_CONCURRENCY,
      async (input) => {
        const hash = await this.contentRuntime.hashFile(
          input.file.path, input.file.size,
          () => input.file.readBytes(),
        );
        return { ...input, hash };
      },
    );

    for (const {
      file,
      existing,
      existingHasPendingDelete,
      restoredDeletedEntry,
      hash,
    } of hashedFiles) {
      const matched = localStateForMatchingHash(existing, hash, file);
      if (matched && !existingHasPendingDelete) {
        updates.push({ entryId: matched.entryId, local: matched });
        continue;
      }

      const renameMatch =
        !existing && !restoredDeletedEntry
          ? renameCandidates.get(hash)?.shift() ?? null
          : null;
      const entry = existing ?? restoredDeletedEntry ?? renameMatch;
      if (renameMatch) {
        reusedEntryIds.add(renameMatch.entryId);
      }
      const remote = entry
        ? remoteById.get(entry.entryId) ?? null
        : visibleRemoteByPath.get(file.path) ?? null;
      const entryId = entry?.entryId ?? remote?.entryId ?? crypto.randomUUID();

      updates.push(await buildLocalFileUpsert({
        metadataCrypto,
        path: await pathForLocalEdit({
          path: file.path, localPath: existing?.path, remotePath: remote?.path, vault: this.deps.scanner,
          getPending: () => localByPath.get(file.path)?.dirty ?? null, getRemoteVaultKey: this.deps.getRemoteVaultKey,
        }),
        entryId,
        base: remote,
        previousLocal: entry,
        hash,
        requireBaseBlob: shouldRequireBaseBlob(file.path, remote),
      }, file.path, file));
      filesQueuedForUpsert += 1;
    }

    for (const entry of missing) {
      if (!entry.path || reusedEntryIds.has(entry.entryId)) continue;
      const remote = remoteById.get(entry.entryId) ?? null;
      const deletion = planServerBackedDelete(remote, entry.path, Date.now);
      if (!deletion) {
        updates.push({
          entryId: entry.entryId,
          clearDirty: true,
          deleteEntry: true,
        });
        continue;
      }

      updates.push({
        entryId: entry.entryId,
        dirty: await buildLocalMutation({ ...deletion.mutation, metadataCrypto }),
        local: deletion.local,
      });
      filesQueuedForDelete += 1;
    }

    await applyScan(store, snapshot, updates, baselines, excludedEntryIds, prepared, checkSelection);

    return {
      filesScanned: localFiles.length,
      filesQueuedForUpsert,
      filesQueuedForDelete,
    };
  }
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
