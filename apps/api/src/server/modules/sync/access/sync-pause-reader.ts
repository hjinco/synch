import type { SyncPauseState } from "./sync-access";

export interface SyncPauseReader {
	readSyncPause(vaultId: string): Promise<SyncPauseState | null>;
}
