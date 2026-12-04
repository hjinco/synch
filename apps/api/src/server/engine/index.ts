export type { VaultAccessDecision, VerifiedVaultAccess } from "./access/decisions";
export { shouldReplaceSocketSession } from "./connections/socket-policy";
export { createVaultEngine, type VaultEngineDependencies } from "./create-vault-engine";
export {
	EntrySyncRequestError,
	SyncCoordinatorApplicationError,
	StaleSocketSessionError,
	VaultAccessError,
} from "./errors";
export { PersistentMaintenanceScheduler } from "./storage/sqlite/persistent-maintenance-scheduler";
export type { MaintenanceAlarm } from "./storage/sqlite/persistent-maintenance-scheduler";
export type { BlobObjectRepository } from "./blobs/objects";
export type { CoordinatorStorageLifecycle } from "./vault/storage";
export type { VaultSyncStatusSummary, VaultSyncStatusWriter } from "./storage/health-store";
export type {
	MaintenanceJobHandler,
	MaintenanceJobHandlers,
	MaintenanceJobKey,
	MaintenanceRunner,
	MaintenanceScheduler,
} from "./maintenance/scheduler";
export type { CoordinatorSocketCounter } from "./storage/sqlite/health-store";
export type {
	CoordinatorDb,
	CoordinatorSqlCursor,
	CoordinatorSqlValue,
	CoordinatorStorageHandle,
} from "./storage/sqlite/storage-handle";
export type { SyncPauseState } from "./vault/state";
export type { SyncRepairIssue, SyncRepairResult } from "./vault/repair";
export type { VaultOperations } from "./operations";
export type { SocketSession, VaultConnections } from "./connections/session";
export type { StorageStatusSnapshot, VaultPolicySnapshot, VaultStateLimits } from "./vault/state";
