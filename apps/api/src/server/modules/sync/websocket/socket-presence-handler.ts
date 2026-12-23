import type { PresenceSelection } from "./requests";
import type { PresenceUpdatedMessage } from "./responses";
import type { SocketGateway } from "./socket-gateway";
import type { SocketSession } from "../../../engine";
import { PresenceStore } from "./presence-store";

export class SocketPresenceHandler {
  private readonly presenceStore = new PresenceStore();

  constructor(
    private readonly socketService: Pick<
      SocketGateway,
      | "readSocketSession"
      | "attachSocketSession"
      | "sendSocketMessage"
      | "broadcastPresenceToWatchers"
      | "broadcastPresenceAvailability"
    >,
  ) {}

  watch(connectionId: string, session: SocketSession, entryIds: readonly string[]): void {
    const presenceWatchEntryIds = [...new Set(entryIds)];
    const newlyWatchedEntryIds = presenceWatchEntryIds.filter(
      (entryId) => !session.presenceWatchEntryIds.includes(entryId),
    );
    const previous = this.presenceStore.get(connectionId);
    const shouldClearPrevious =
      (previous && !presenceWatchEntryIds.includes(previous.entryId)) ||
      (session.presenceEntryId !== null &&
        !presenceWatchEntryIds.includes(session.presenceEntryId));
    this.socketService.attachSocketSession(connectionId, {
      ...session,
      presenceEntryId: shouldClearPrevious ? null : session.presenceEntryId,
      presenceWatchEntryIds,
      wantsPresence: true,
    });
    if (shouldClearPrevious) {
      const cleared = this.presenceStore.clear(connectionId);
      if (cleared) {
        this.broadcastPresenceCleared(cleared.entryId, connectionId);
      }
    }
    if (!this.socketService.broadcastPresenceAvailability()) {
      this.presenceStore.clearAll();
      return;
    }
    for (const entryId of newlyWatchedEntryIds) {
      this.sendPresenceSnapshots(entryId, connectionId);
    }
  }

  unwatch(connectionId: string, session: SocketSession): void {
    const previous = this.presenceStore.clear(connectionId);
    this.socketService.attachSocketSession(connectionId, {
      ...session,
      presenceEntryId: null,
      presenceWatchEntryIds: [],
      wantsPresence: false,
    });
    if (previous) {
      this.broadcastPresenceCleared(previous.entryId, connectionId);
    }
    if (!this.socketService.broadcastPresenceAvailability()) {
      this.presenceStore.clearAll();
    }
  }

  clear(connectionId: string, session: SocketSession): void {
    if (!session.wantsPresence) {
      return;
    }
    const previous = this.presenceStore.clear(connectionId);
    this.socketService.attachSocketSession(connectionId, {
      ...session,
      presenceEntryId: null,
    });
    if (previous) {
      this.broadcastPresenceCleared(previous.entryId, connectionId);
    }
  }

  update(
    connectionId: string,
    session: SocketSession,
    entryId: string,
    selection: PresenceSelection,
  ): void {
    if (!session.wantsPresence) {
      return;
    }

    const previous = this.presenceStore.get(connectionId);
    const decision = this.presenceStore.tryStore(connectionId, entryId, selection);
    if (decision !== "ok") {
      return;
    }
    this.socketService.attachSocketSession(connectionId, {
      ...session,
      presenceEntryId: entryId,
    });
    if (previous && previous.entryId !== entryId) {
      this.broadcastPresenceCleared(previous.entryId, connectionId);
    }
    this.pushPresenceUpdated(connectionId, entryId, selection);
    if (!previous || previous.entryId !== entryId) {
      this.sendPresenceSnapshots(entryId, connectionId);
    }
  }

  handleDisconnect(connectionId: string): void {
    const previous = this.presenceStore.clear(connectionId);
    if (previous) {
      this.broadcastPresenceCleared(previous.entryId, connectionId);
    }
    if (!this.socketService.broadcastPresenceAvailability(connectionId)) {
      this.presenceStore.clearAll();
    }
  }

  private broadcastPresenceCleared(entryId: string, presenceId: string): void {
    this.socketService.broadcastPresenceToWatchers(entryId, presenceId, {
      type: "presence_cleared",
      presenceId,
    });
  }

  private sendPresenceSnapshots(entryId: string, connectionId: string): void {
    for (const snapshot of this.presenceStore.listByEntryId(entryId, connectionId)) {
      this.pushPresenceUpdated(
        snapshot.presenceId,
        snapshot.entryId,
        snapshot.selection,
        connectionId,
      );
    }
  }

  private pushPresenceUpdated(
    presenceId: string,
    entryId: string,
    selection: PresenceSelection,
    toConnectionId?: string,
  ): void {
    const session = this.socketService.readSocketSession(presenceId);
    if (!session) {
      return;
    }
    const message: PresenceUpdatedMessage = {
      type: "presence_updated",
      presenceId,
      entryId,
      userId: session.userId,
      displayName: session.displayName,
      selection,
    };
    if (toConnectionId) {
      this.socketService.sendSocketMessage(toConnectionId, message);
      return;
    }
    this.socketService.broadcastPresenceToWatchers(entryId, presenceId, message);
  }
}
