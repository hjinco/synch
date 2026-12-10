export type { SyncAccess, AuthorizedRequests, SyncRequest, SyncTokenResponse } from "@synch/sync-transport/access";
export type { NativeFileAccess } from "./content/native-files";
export type { ReconcileOnceResult } from "./host/local";
export type {
  ChangedFile,
  LocalChangeEvent,
  LocalFileEvent,
  SyncChangeSource,
  SyncChangeSourceContext,
  SyncTerminalStopReason,
  SyncVaultConfigSource,
} from "./host/platform";
export { SyncRuntime, type SyncRuntimeDeps, type SyncHistory, type SyncPresence, type SyncResult } from "./runtime";
export type { SyncBlockedSyncFile } from "./store/records";
export * from "./diagnostics/user-visible-status";
export type {
  SyncStopScope,
  DeletedEntryPageCursor,
  EntryVersion,
  EntryVersionPageCursor,
  SyncEntryVersionsPage,
  SyncDeletedEntriesPage,
  SyncDeletedEntry,
  SyncDeletedEntriesRestoreResult,
  SyncDeletedEntryRestoreFailure,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntryPurgeFailure,
  SyncEntryVersionPreview,
} from "./types";
export { isSyncPausedError } from "./transport/sync-pause";
export type { PresencePosition, PresenceSelection, PresenceUpdatedPush, SyncStorageStatus } from "./transport/realtime/contracts";
export type { SyncSocket, SyncSocketEvents, WebSocketFactory } from "./transport/realtime/protocol";
