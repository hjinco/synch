import type { SocketSession, VaultConnections } from "../../../engine";
import type {
  PresenceClearedMessage,
  PresenceUpdatedMessage,
  ServerControlMessage,
} from "./responses";

export interface SocketGateway extends VaultConnections {
  attachSocketSession(connectionId: string, session: SocketSession): void;
  sendSocketMessage(connectionId: string, message: ServerControlMessage): boolean;
  sendSocketBinary(
    connectionId: string,
    frame: ArrayBuffer,
    signal: AbortSignal,
  ): boolean | Promise<boolean>;
  broadcastPresenceToWatchers(
    entryId: string,
    excludedConnectionId: string,
    message: PresenceUpdatedMessage | PresenceClearedMessage,
  ): void;
  broadcastPresenceAvailability(excludedConnectionId?: string): boolean;
  broadcastExcept(excludedConnectionId: string | undefined, message: ServerControlMessage): void;
}
