import type { StorageStatusSnapshot, VaultPolicySnapshot } from "../../domain/vault-health/state";
import type { SocketAuthorization } from "../../domain/access/socket-policy";

export type EntrySession = SocketAuthorization & {
  /** Only WebSocket requests can use a renewed deadline after waiting. */
  connectionId?: string;
  /** Unix milliseconds, persisted across Durable Object hibernation. */
  authExpiresAt: number;
};

export type SocketSession = EntrySession & {
  /** Absent on attachments created before the hello requirement. */
  helloPending?: boolean;
  client?: { type: "obsidian-plugin" | "cli"; version: string };
  displayName: string;
  wantsStorageStatus: boolean;
  wantsPresence: boolean;
  presenceEntryId: string | null;
  presenceWatchEntryIds: string[];
};

export interface VaultConnections {
  readSocketSession(connectionId: string): SocketSession | null;
  listSocketSessions(): {
    connectionId: string;
    session: SocketSession;
    close: (code: number, reason: string) => void;
  }[];
  closeSocket(connectionId: string, code: number, reason: string): void;
  closeAllSockets(code: number, reason: string): void;
  broadcastStorageStatus(update: { storageStatus: StorageStatusSnapshot }): void;
  broadcastPolicyUpdated(update: {
    policy: VaultPolicySnapshot;
    storageStatus: StorageStatusSnapshot;
  }): void;
}
