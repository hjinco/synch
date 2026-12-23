import type { SyncPauseState, VaultStateLimits } from "../../domain/vault-health/state";

export interface CoordinatorStateStore {
  currentCursor(): number;
  ensureVaultState(vaultId: string, initialLimits: VaultStateLimits): void;
  readVaultId(): string | null;
  readSyncPause(): SyncPauseState | null;
  clearSyncPause(): void;
  vaultStateExistsFor(vaultId: string): boolean;
  readVaultLimits(): VaultStateLimits;
  applyVaultPolicy(vaultId: string, limits: VaultStateLimits): boolean;
  readSessionState():
    | (VaultStateLimits & {
        vaultId: string;
        syncPausedAt: number | null;
        storageUsedBytes: number;
        syncPauseReason: string | null;
        currentCursor: number;
      })
    | null;
  recordGcCompleted(now: number): void;
  readStorageUsedBytes(): number;
  adjustStorageUsedBytes(delta: number): void;
  pauseSync(now: number, reason: string, replaceReason?: boolean): void;
  saveCommit(cursor: number, now: number): void;
}
