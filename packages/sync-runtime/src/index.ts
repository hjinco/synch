export { SyncRealtimeError } from "./transport/realtime/contracts";
export {
  ensureInitialized as initializeSyncRuntime,
  minimumApiVersion,
  serverUpgradeDeadline,
} from "./wasm/bindings.js";
export { isManagedSyncServer } from "./host/deployment";
export type {
  SyncAccess,
  AuthorizedRequests,
  SyncRequest,
  SyncTokenResponse,
} from "@synch/sync-transport/access";
export type { ReconcileOnceResult, SyncResult } from "./host/local";
export type {
  ChangedFile,
  LocalChangeEvent,
  LocalFileEvent,
  SyncChangeSource,
  SyncChangeSourceContext,
  SyncTerminalStopReason,
  SyncVaultConfigSource,
} from "./host/platform";
export { SyncRuntime, type SyncRuntimeDeps, type SyncHistory, type SyncPresence } from "./runtime";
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
export type {
  PresencePosition,
  PresenceSelection,
  PresenceUpdatedPush,
  SyncStorageStatus,
} from "./transport/realtime/contracts";
export type { SyncSocket, SyncSocketEvents, WebSocketFactory } from "./transport/realtime/protocol";
