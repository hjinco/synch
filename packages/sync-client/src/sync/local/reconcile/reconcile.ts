import {
  shouldRequireBaseBlob,
  canSkipHash,
  localStateForMatchingHash,
  planServerBackedDelete,
} from "@synch/sync-engine";
import type { SyncContentRuntime, SyncContentRuntimeDeps } from "../../content/content-runtime";
import { createSyncCryptoContext, type SyncCryptoContext } from "../../crypto/crypto";
import {
  retrySyncStateWork,
  syncStateCoordinator,
  type SyncStateSnapshot,
} from "../../state/concurrency/coordinator";
import { buildLocalFileUpsert, buildLocalMutation } from "../../state/mutation/build";
import type { SyncDiagnostics } from "../../diagnostics/types";
import type { SyncVaultFile } from "../../vault/ports";
import { pathForLocalEdit } from "../mutations/path";
import { applyScan, type SyncLocalReconcileStore } from "./apply";
import {
  scanKnownEntries,
  type ReconcileHashInput,
  type ScanPolicy,
} from "./scan";

const DEFAULT_RECONCILE_HASH_CONCURRENCY = 8;

export interface SyncLocalReconcileServiceDeps extends SyncContentRuntimeDeps, ScanPolicy {
  getSyncStore: () => SyncLocalReconcileStore | null;
  getRemoteVaultKey: () => Uint8Array;
  diagnostics?: Pick<SyncDiagnostics, "record">;
  onCanceledDeletes?: (entries: Map<string, string>) => void;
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
    const files = new Map<string, SyncVaultFile>();
    for (const file of await this.deps.scanner.listFiles()) files.set(file.path, file);
    const snapshot = await store.listReconcileEntryStates();
    const {
      cleanupUpdates: updates, excludedEntryIds, baselines, canceledDeletes,
      localByPath, remoteById, visibleRemoteByPath, pendingDeletes, missing, renameCandidates,
    } = await scanKnownEntries(this.deps, snapshot, files, metadataCrypto);
    const reusedEntryIds = new Set<string>();
    let filesQueuedForUpsert = 0;
    const queuedDeletes: string[] = [];

    const hashInputs: ReconcileHashInput[] = [];
    for (const file of files.values()) {
      const tracked = localByPath.get(file.path);
      const existing = tracked?.local ?? pendingDeletes.get(file.path) ?? null;
      // A rename or restoration must update metadata even when the bytes match.
      const needsUpsert = !!existing && (existing.path !== file.path || existing.deleted || tracked?.dirty?.op === "delete");
      if (!needsUpsert && canSkipHash(existing, { mtime: file.mtime, size: file.size })) continue;
      hashInputs.push({ file, existing, needsUpsert });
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

    for (const { file, existing, needsUpsert, hash } of hashedFiles) {
      const matched = !needsUpsert && localStateForMatchingHash(existing, hash, { mtime: file.mtime, size: file.size });
      if (matched) {
        updates.push({ entryId: matched.local.entryId, local: matched.local });
        continue;
      }

      // A known remote path (including a confirmed alias) is stronger
      // evidence of ownership than another missing file with identical bytes.
      const owner = visibleRemoteByPath.get(file.path);
      const renameMatch = existing || owner ? null : renameCandidates.get(hash)?.shift() ?? null;
      const entry = existing ?? renameMatch;
      if (renameMatch) {
        reusedEntryIds.add(renameMatch.entryId);
      }
      const remote = entry
        ? remoteById.get(entry.entryId) ?? null
        : owner ?? null;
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
      const deletion = planServerBackedDelete(remote, entry.path, Date.now());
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
      queuedDeletes.push(entry.path);
    }

    await applyScan(store, snapshot, updates, baselines, excludedEntryIds, prepared, checkSelection);

    for (const update of updates) {
      if (update.dirty) canceledDeletes.delete(update.entryId);
    }
    this.deps.onCanceledDeletes?.(canceledDeletes);

    for (const path of queuedDeletes) {
      this.deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
    }

    return {
      filesScanned: files.size,
      filesQueuedForUpsert,
      filesQueuedForDelete: queuedDeletes.length,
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
