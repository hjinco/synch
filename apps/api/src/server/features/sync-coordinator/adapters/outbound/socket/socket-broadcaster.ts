import type {
	PolicyUpdatedMessage, PresenceClearedMessage, PresenceUpdatedMessage,
	ServerControlMessage, SocketSession, StorageStatusUpdatedMessage,
} from "../../../application/dto/types";

export abstract class SocketBroadcaster<Socket> {
	protected abstract socketsForBroadcast(): Iterable<Socket>;
	protected abstract sessionForBroadcast(socket: Socket): SocketSession | null;
	protected abstract connectionIdFor(socket: Socket): string | null;
	protected abstract trySend(socket: Socket, encoded: string): boolean;

	broadcastStorageStatus(message: StorageStatusUpdatedMessage): void {
		this.sendTo(this.socketsForBroadcast(), message, (socket) => this.sessionForBroadcast(socket)?.wantsStorageStatus === true);
	}

	broadcastPolicyUpdated(message: PolicyUpdatedMessage): void {
		this.sendTo(this.socketsForBroadcast(), message);
	}

	broadcastExcept(excludedConnectionId: string, message: ServerControlMessage): void {
		this.sendTo(this.socketsForBroadcast(), message, (socket) => this.connectionIdFor(socket) !== excludedConnectionId);
	}

	broadcastPresenceToWatchers(
		entryId: string,
		excludedConnectionId: string,
		message: PresenceUpdatedMessage | PresenceClearedMessage,
	): void {
		this.sendTo(this.socketsForBroadcast(), message, (socket) => {
			const session = this.presenceWatcher(socket, excludedConnectionId);
			return session?.presenceWatchEntryIds.includes(entryId) ?? false;
		});
	}

	broadcastPresenceAvailability(excludedConnectionId?: string): boolean {
		const watchers = Array.from(this.socketsForBroadcast()).filter(
			(socket) => this.presenceWatcher(socket, excludedConnectionId),
		);
		const enabled = watchers.length > 1;
		this.sendTo(watchers, { type: "presence_availability", enabled });
		return enabled;
	}

	private presenceWatcher(socket: Socket, excludedConnectionId?: string): SocketSession | null {
		const id = this.connectionIdFor(socket);
		if (!id || id === excludedConnectionId) return null;
		const session = this.sessionForBroadcast(socket);
		return session?.wantsPresence ? session : null;
	}

	private sendTo(
		sockets: Iterable<Socket>,
		message: ServerControlMessage,
		includes?: (socket: Socket) => boolean,
	): void {
		const encoded = JSON.stringify(message);
		for (const socket of sockets) {
			if (!includes || includes(socket)) this.trySend(socket, encoded);
		}
	}
}
