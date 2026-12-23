import { type SocketSession, type VaultConnections, V3_OBJECT_LIMITS } from "../../../engine";
import {
  socketPolicy,
  type PresenceClearedMessage,
  type PresenceUpdatedMessage,
  type ServerControlMessage,
  type StorageStatusUpdatedMessage,
} from "./responses";

export abstract class SocketBroadcaster<Socket> {
  protected abstract socketsForBroadcast(): Iterable<Socket>;
  protected abstract sessionForBroadcast(socket: Socket): SocketSession | null;
  protected abstract connectionIdFor(socket: Socket): string | null;
  protected abstract trySend(socket: Socket, encoded: string): boolean;

  broadcastStorageStatus(update: Omit<StorageStatusUpdatedMessage, "type">): void {
    this.sendTo(
      this.socketsForBroadcast(),
      { type: "storage_status_updated", ...update },
      (socket) => this.sessionForBroadcast(socket)?.wantsStorageStatus === true,
    );
  }

  broadcastPolicyUpdated(update: Parameters<VaultConnections["broadcastPolicyUpdated"]>[0]): void {
    this.sendTo(this.socketsForBroadcast(), {
      type: "policy_updated",
      ...update,
      policy: socketPolicy(update.policy),
      objectLimits: V3_OBJECT_LIMITS,
    });
  }

  broadcastExcept(excludedConnectionId: string | undefined, message: ServerControlMessage): void {
    this.sendTo(
      this.socketsForBroadcast(),
      message,
      (socket) => this.connectionIdFor(socket) !== excludedConnectionId,
    );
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
    const watchers = Array.from(this.socketsForBroadcast()).filter((socket) =>
      this.presenceWatcher(socket, excludedConnectionId),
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
