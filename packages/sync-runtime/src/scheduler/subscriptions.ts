import type { PresenceSelection } from "../remote/presence";
import {
  normalizePresenceEntryIds,
  SyncRealtimeConnectionError,
  type SyncRealtimeSession,
  type SyncStorageStatus,
} from "../remote/realtime/protocol";
import type { SyncAutoLoopDeps } from "./contracts";

/** Keeps watch preferences across connections; the loop owns the session itself. */
export class SyncSessionSubscriptions {
  private storageStatusWatching = false;
  private presenceWatching = false;
  private presenceWatchEntryIds: string[] = [];
  // Keep the last successful watch until a replacement or unsubscribe succeeds.
  private sentPresenceEntryIds: string[] | null = null;
  private presenceAvailable = false;
  private presenceSupported = true;
  private presenceCleared = false;

  constructor(
    private readonly deps: Pick<SyncAutoLoopDeps,
      "onStorageStatusChange" | "onPresenceAvailabilityChanged" | "onPresenceSessionReset"
    >,
    private readonly getSession: () => SyncRealtimeSession | null,
    private readonly onError: (error: unknown) => void,
  ) {}

  restore(session: SyncRealtimeSession): void {
    this.presenceSupported = session.presenceSupported !== false;
    this.sentPresenceEntryIds = null;
    this.setPresenceAvailability(false);
    if (this.storageStatusWatching) {
      this.applyStorageStatusWatch();
    }
    if (this.presenceWatching) {
      this.applyPresenceWatch();
    }
  }

  resetPresence(): void {
    this.sentPresenceEntryIds = null;
    this.setPresenceAvailability(false);
    this.deps.onPresenceSessionReset?.();
  }

  disconnect(): void {
    this.deps.onStorageStatusChange?.(null);
    this.resetPresence();
  }

  setStorageStatusWatching(enabled: boolean): void {
    if (this.storageStatusWatching === enabled) {
      return;
    }

    this.storageStatusWatching = enabled;
    if (!enabled) {
      this.deps.onStorageStatusChange?.(null);
    }
    this.applyStorageStatusWatch();
  }

  reportPolicyStorageStatus(status: SyncStorageStatus): void {
    if (this.storageStatusWatching) {
      this.deps.onStorageStatusChange?.(status);
    }
  }

  setPresenceWatching(enabled: boolean): void {
    const disabling = this.presenceWatching && !enabled;
    this.presenceWatching = enabled;
    if (disabling) {
      this.presenceWatchEntryIds = [];
      this.setPresenceAvailability(false);
      this.deps.onPresenceSessionReset?.();
    }
    this.applyPresenceWatch();
  }

  setPresenceWatchEntryIds(entryIds: string[]): void {
    this.presenceWatchEntryIds = normalizePresenceEntryIds(entryIds);
    if (this.presenceWatching) {
      this.applyPresenceWatch();
    }
  }

  setPresenceAvailability(enabled: boolean): void {
    if (this.presenceAvailable === enabled) {
      return;
    }
    this.presenceAvailable = enabled;
    this.presenceCleared = false;
    this.deps.onPresenceAvailabilityChanged?.(enabled);
  }

  updatePresence(entryId: string, selection: PresenceSelection): void {
    if (this.canPublishPresence()) {
      this.withSession((session) => {
        session.updatePresence(entryId, selection);
        this.presenceCleared = false;
      });
    }
  }

  clearPresence(): void {
    if (this.canPublishPresence() && !this.presenceCleared) {
      this.withSession((session) => {
        session.clearPresence();
        // Remember only a successful send. Availability changes reset this
        // so a restored session can synchronize its empty state again.
        this.presenceCleared = true;
      });
    }
  }

  private canPublishPresence(): boolean {
    return this.presenceWatching && this.presenceSupported && this.presenceAvailable;
  }

  private applyStorageStatusWatch(): void {
    this.withSession((session) => {
      if (this.storageStatusWatching) {
        session.watchStorageStatus();
        this.deps.onStorageStatusChange?.({
          storageUsedBytes: session.storageUsedBytes,
          storageLimitBytes: session.storageLimitBytes,
        });
      } else {
        session.unwatchStorageStatus();
      }
    });
  }

  private applyPresenceWatch(): void {
    if (!this.presenceSupported) {
      return;
    }

    this.withSession((session) => {
      const entries = this.presenceWatching ? this.presenceWatchEntryIds : null;
      if (samePresenceEntryIds(entries, this.sentPresenceEntryIds)) return;
      if (entries) session.watchPresence(entries);
      else session.unwatchPresence();
      this.sentPresenceEntryIds = entries;
    });
  }

  private withSession(work: (session: SyncRealtimeSession) => void): void {
    const session = this.getSession();
    if (!session) {
      return;
    }

    try {
      work(session);
    } catch (error) {
      // Connection failures are handled by the loop's close/reconnect path.
      if (!(error instanceof SyncRealtimeConnectionError)) {
        this.onError(error);
      }
    }
  }
}

function samePresenceEntryIds(left: string[] | null, right: string[] | null): boolean {
  if (!left || !right) return left === right;
  if (left.length !== right.length) {
    return false;
  }

  const rightSet = new Set(right);
  return left.every((entryId) => rightSet.has(entryId));
}
