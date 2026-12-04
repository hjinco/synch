export type { VaultAccessDecision, VerifiedVaultAccess } from "./access/decisions";
export { shouldReplaceSocketSession } from "./connections/socket-policy";
export { createVaultEngine, type VaultEngineDependencies } from "./create-vault-engine";
export { EntrySyncRequestError, SyncCoordinatorApplicationError, StaleSocketSessionError, VaultAccessError } from "./errors";
export { PersistentMaintenanceScheduler } from "./storage/sqlite/persistent-maintenance-scheduler";
export type { MaintenanceAlarm } from "./storage/sqlite/persistent-maintenance-scheduler";
export type {
	BlobObjectRepository,
	CoordinatorStorageLifecycle,
	MaintenanceJobHandler,
	MaintenanceJobHandlers,
	MaintenanceJobKey,
	MaintenanceRunner,
	MaintenanceScheduler,
	VaultSyncStatusSummary,
	VaultSyncStatusWriter,
} from "./storage";
export type { CoordinatorSocketCounter } from "./storage/sqlite/health-store";
export type {
	CoordinatorDb,
	CoordinatorSqlCursor,
	CoordinatorSqlValue,
	CoordinatorStorageHandle,
} from "./storage/sqlite/storage-handle";
export type {
	SyncPauseState,
	SyncRepairIssue,
	SyncRepairResult,
} from "./sync-repair";
export type { VaultOperations } from "./operations";
export type { SocketSession, VaultConnections } from "./connections/session";
export type { StorageStatusSnapshot, VaultPolicySnapshot, VaultStateLimits } from "./vault/state";
