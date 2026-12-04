import type { SocketSession, VaultConnections } from "../../../engine";
import type { PresenceClearedMessage, PresenceUpdatedMessage, ServerControlMessage } from "./responses";

export interface SocketGateway extends VaultConnections {
	readSocketSession(connectionId: string): SocketSession | null;
	attachSocketSession(connectionId: string, session: SocketSession): void;
	sendSocketMessage(connectionId: string, message: ServerControlMessage): boolean;
	broadcastPresenceToWatchers(
		entryId: string,
		excludedConnectionId: string,
		message: PresenceUpdatedMessage | PresenceClearedMessage,
	): void;
	broadcastPresenceAvailability(excludedConnectionId?: string): boolean;
	broadcastExcept(excludedConnectionId: string, message: ServerControlMessage): void;
}
