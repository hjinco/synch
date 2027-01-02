import type { SyncPresence, SyncPresenceEvents } from "@synch/sync-runtime";

export type { PresenceUpdatedPush, SyncPresenceEvents as PresenceRelay } from "@synch/sync-runtime";

export interface PluginPresence extends SyncPresence {
  setRelay(relay: SyncPresenceEvents | null): void;
}
