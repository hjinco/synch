import type { StorageStatusSnapshot, VaultPolicySnapshot } from "../vault/state";

export type SocketSession = {
	accessVersion?: number;
	userId: string;
	localVaultId: string;
	vaultId: string;
	displayName: string;
	wantsStorageStatus: boolean;
	wantsPresence: boolean;
	presenceEntryId: string | null;
	presenceWatchEntryIds: string[];
};

export interface VaultConnections {
	listSocketSessions(): { connectionId: string; session: SocketSession }[];
	closeSocket(connectionId: string, code: number, reason: string): void;
	closeAllSockets(code: number, reason: string): void;
	broadcastStorageStatus(update: { storageStatus: StorageStatusSnapshot }): void;
	broadcastPolicyUpdated(update: {
		policy: VaultPolicySnapshot;
		storageStatus: StorageStatusSnapshot;
	}): void;
}
