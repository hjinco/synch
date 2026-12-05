import type { SyncEngineContract } from "@synch/sync-engine";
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
  type ScanPolicy,
} from "./scan";

const DEFAULT_RECONCILE_HASH_CONCURRENCY = 8;

export interface SyncLocalReconcileServiceDeps extends SyncContentRuntimeDeps, ScanPolicy {
  engine: SyncEngineContract;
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
  private readonly engine: SyncEngineContract;
  private readonly contentRuntime: SyncContentRuntime;

  constructor(private readonly deps: SyncLocalReconcileServiceDeps) {
    this.engine = deps.engine;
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
      localByPath, remoteById, visibleRemoteByPath, pendingDeletes, missing,
    } = await scanKnownEntries(this.engine, this.deps, snapshot, files, metadataCrypto);
    const scan = [...files.values()].map(({ path, mtime, size }) => {
      const tracked = localByPath.get(path);
      return {
        path, mtime, size,
        existing: tracked?.local ?? pendingDeletes.get(path) ?? null,
        pendingDelete: tracked?.dirty?.op === "delete",
      };
    });
    const hashed = await mapWithConcurrency(
      this.engine.filesToHash(scan),
      this.deps.hashConcurrency ?? DEFAULT_RECONCILE_HASH_CONCURRENCY,
      async input => {
        const file = files.get(input.path)!;
        const hash = await this.contentRuntime.hashFile(file.path, file.size, () => file.readBytes());
        const base = input.existing ? remoteById.get(input.existing.entryId) : visibleRemoteByPath.get(file.path);
        return { ...input, hash, base: base ?? null };
      },
    );
    const actions = this.engine.planReconcile({
      files: hashed,
      missing: missing.map(local => ({ local, base: remoteById.get(local.entryId) ?? null })),
      now: Date.now(),
    });
    let filesQueuedForUpsert = 0;
    const queuedDeletes: string[] = [];
    for (const action of actions) {
      switch (action.kind) {
        case "refresh":
          updates.push({ entryId: action.local.entryId, local: action.local });
          break;
        case "forget":
          updates.push({ entryId: action.entryId, clearDirty: true, deleteEntry: true });
          break;
        case "delete": {
          const { local, mutation } = action.deletion;
          updates.push({
            entryId: local.entryId, local,
            dirty: await buildLocalMutation({ ...mutation, metadataCrypto }),
          });
          queuedDeletes.push(mutation.path);
          break;
        }
        case "upsert": {
          const { path, previous, base, hash, requireBaseBlob } = action;
          const tracked = localByPath.get(path);
          const existing = tracked?.local ?? pendingDeletes.get(path);
          updates.push(await buildLocalFileUpsert({
            metadataCrypto,
            path: await pathForLocalEdit({
              path, localPath: existing?.path, remotePath: base?.path, vault: this.deps.scanner,
              getPending: () => tracked?.dirty ?? null, getRemoteVaultKey: this.deps.getRemoteVaultKey,
            }),
            entryId: previous?.entryId ?? base?.entryId ?? crypto.randomUUID(),
            base, previousLocal: previous, hash, requireBaseBlob,
          }, path, files.get(path)!));
          filesQueuedForUpsert += 1;
          break;
        }
        default:
          action satisfies never;
      }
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
