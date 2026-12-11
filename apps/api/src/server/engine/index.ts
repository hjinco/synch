export { purgeCoordinatorState } from "./adapters/sqlite/purge-state";
export { EntrySyncRequestError } from "./domain/replication/paging";
export type { EngineRuntime } from "./application/ports/runtime";
export type { MaintenanceJobKey } from "./domain/vault-health/deadlines";
export type { VaultAccessDecision, VerifiedVaultAccess } from "./domain/access/decisions";
export { shouldReplaceSocketSession } from "./domain/access/socket-policy";
export { createVaultEngine, type VaultEngineDependencies } from "./create-vault-engine";
export {
	SyncCoordinatorApplicationError,
	StaleSocketSessionError,
	VaultAccessError,
} from "./application/errors";
export { PersistentMaintenanceScheduler } from "./adapters/sqlite/persistent-maintenance-scheduler";
export type { MaintenanceAlarm } from "./adapters/sqlite/persistent-maintenance-scheduler";
export type { BlobObjectRepository } from "./application/ports/blob-objects";
export type { CoordinatorStorageLifecycle } from "./application/ports/storage-lifecycle";
export type { VaultSyncStatusSummary, VaultSyncStatusWriter } from "./application/ports/health-store";
export type {
	MaintenanceJobHandler,
	MaintenanceJobHandlers,
	MaintenanceRunner,
	MaintenanceScheduler,
} from "./application/ports/maintenance";
export type { CoordinatorSocketCounter } from "./adapters/sqlite/health-store";
export type {
	CoordinatorDb,
	CoordinatorSqlCursor,
	CoordinatorSqlValue,
	CoordinatorStorageHandle,
} from "./adapters/sqlite/storage-handle";
export type { SyncPauseState } from "./domain/vault-health/state";
export type { SyncRepairIssue, SyncRepairResult } from "./domain/vault-health/repair-policy";
export type { VaultOperations } from "./operations";
export type { SocketSession, VaultConnections } from "./application/ports/session";
export type { StorageStatusSnapshot, VaultPolicySnapshot, VaultStateLimits } from "./domain/vault-health/state";
