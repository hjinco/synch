import type { VaultSyncHealthStatus } from "../../domain/vault-health/health-policy";
import type { StorageStatusSnapshot } from "../../domain/vault-health/state";

export type VaultHealthSnapshot = {
  vaultId: string;
  currentCursor: number;
  entryCount: number;
  liveBlobCount: number;
  stagedBlobCount: number;
  pendingDeleteBlobCount: number;
  collectiblePendingDeleteBlobCount: number;
  storageUsedBytes: number;
  storageLimitBytes: number;
  activeLocalVaultCount: number;
  websocketCount: number;
  oldestStagedBlobAgeMs: number | null;
  oldestPendingDeleteAgeMs: number | null;
  lastCommitAt: number | null;
  lastGcAt: number | null;
};

export type VaultSyncStatusSummary = VaultHealthSnapshot & {
  healthStatus: VaultSyncHealthStatus;
  healthReasons: string[];
};

export interface HealthStateStore {
  readHealthSnapshot(now: number, activeCursorTtlMs: number): VaultHealthSnapshot | null;
  readStorageStatus(): StorageStatusSnapshot;
}

export interface VaultSyncStatusWriter {
  upsert(summary: VaultSyncStatusSummary, flushedAt: number): Promise<void>;
}

export interface StorageChangeNotifications {
  scheduleSummaryFlush(now?: number): Promise<void>;
  notifyStorageStatusChanged(): void;
}
