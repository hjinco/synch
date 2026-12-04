export type { ReconcileOnceResult } from "./sync/local/reconcile/reconcile";
export type { SyncStopScope, SyncTerminalStopReason } from "./sync/engine/auto-sync";
export * from "./sync/runtime/change-source";
export * from "./sync/runtime/sync-engine";
export * from "./sync/runtime/user-visible-status";
export * from "./sync/runtime/vault-config-source";
export type {
  SyncEntryVersionsPage,
  SyncDeletedEntriesPage,
  SyncDeletedEntry,
  SyncDeletedEntriesRestoreResult,
  SyncDeletedEntryRestoreFailure,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntryPurgeFailure,
  SyncEntryVersionPreview,
} from "./sync/runtime/version-history-service";
