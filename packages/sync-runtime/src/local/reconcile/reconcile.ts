import { planReconcile } from "./plan";
import { createSyncCryptoContext } from "../../crypto/crypto";
import type { SyncDiagnostics } from "../../diagnostics/types";
import { retrySyncStateWork, syncStateCoordinator } from "../../state/concurrency/coordinator";
import { applyScan, type SyncLocalReconcileStore } from "./apply";
import { collectScan, type ScanPolicy } from "./scan";

export interface SyncLocalReconcileServiceDeps extends ScanPolicy {
  getSyncStore: () => SyncLocalReconcileStore | null;
  getRemoteVaultKey: () => Uint8Array;
  diagnostics?: Pick<SyncDiagnostics, "record">;
  onCanceledDeletes?: (entries: Map<string, string>) => void;
}

export interface ReconcileOnceResult {
  filesScanned: number;
  filesQueuedForUpsert: number;
  filesQueuedForDelete: number;
}

export class SyncLocalReconcileService {
  constructor(private readonly deps: SyncLocalReconcileServiceDeps) {}

  async reconcileOnce(checkSelection?: () => void): Promise<ReconcileOnceResult> {
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const crypto = createSyncCryptoContext(this.deps.getRemoteVaultKey());
    try {
      return await retrySyncStateWork(async () => {
        const snapshot = syncStateCoordinator(store).watch();
        try {
          const scan = await collectScan(this.deps, store, crypto);
          const actions = planReconcile(scan.input);
          const { filesQueuedForUpsert, queuedDeletes } = await applyScan(
            this.deps, store, crypto, scan, actions, snapshot, checkSelection,
          );
          this.deps.onCanceledDeletes?.(scan.canceledDeletes);
          for (const path of queuedDeletes) {
            this.deps.diagnostics?.record({ type: "local_file_queued", operation: "delete", path, source: "scan" });
          }
          return { filesScanned: scan.files.size, filesQueuedForUpsert, filesQueuedForDelete: queuedDeletes.length };
        } finally {
          snapshot.dispose();
        }
      });
    } finally {
      crypto.dispose();
    }
  }
}
