export type { VaultAccessDecision, VerifiedVaultAccess } from "./access/decisions";
export type { CoordinatorApi } from "./bind-coordinator-api";
export { PresenceStore } from "./connection/presence-store";
export { SocketBroadcaster } from "./connection/socket-broadcaster";
export { shouldReplaceSocketSession } from "./connection/socket-policy";
export { SyncCoordinatorApplicationError } from "./coordinator-errors";
export { createVaultEngine, type VaultEngineDependencies, type VaultControl } from "./create-vault-engine";
export { StaleSocketSessionError, VaultAccessError } from "./errors";
export { PersistentMaintenanceScheduler } from "./storage/sqlite/persistent-maintenance-scheduler";
export type { MaintenanceAlarm } from "./storage/sqlite/persistent-maintenance-scheduler";
export { clientControlMessageSchema } from "./protocol";
export type {
	BlobObjectRepository,
	CoordinatorStorageLifecycle,
	HealthStateStore,
	LocalVaultConnectionStore,
	MaintenanceJobHandler,
	MaintenanceJobHandlers,
	MaintenanceJobKey,
	MaintenanceRunner,
	MaintenanceScheduler,
	SocketGateway,
	VaultStateStore,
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
export type {
	ClientControlMessage,
	CommitMutationMessage,
	CommitMutationsMessage,
	CommitMutationsResult,
	PresenceSelection,
	PresenceUpdatedMessage,
	RestoreEntryVersionResult,
	RestoreEntryVersionsResult,
	ServerControlMessage,
	SessionErrorMessage,
	SocketSession,
} from "./types";
