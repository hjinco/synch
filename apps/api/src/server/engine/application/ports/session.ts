import type { StorageStatusSnapshot, VaultPolicySnapshot } from "../../domain/vault-health/state";
import type { EntryAuthor } from "../../domain/replication/types";

export type EntrySession = EntryAuthor & Pick<SocketSession, "accessVersion">;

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
