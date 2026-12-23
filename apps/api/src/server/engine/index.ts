export { purgeCoordinatorState } from "./adapters/sqlite/purge-state";
export { EntrySyncRequestError } from "./domain/replication/paging";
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
export type { BlobObjectRepository, CiphertextStorage } from "./application/ports/blob-objects";
export type { CoordinatorStorageLifecycle } from "./application/ports/storage-lifecycle";
export type {
  VaultSyncStatusSummary,
  VaultSyncStatusWriter,
} from "./application/ports/health-store";
export type { MaintenanceRunner, MaintenanceScheduler } from "./application/ports/maintenance";
export type { CoordinatorSocketCounter } from "./adapters/sqlite/health-store";
export type {
  CoordinatorDb,
  CoordinatorSqlCursor,
  CoordinatorSqlValue,
  CoordinatorStorageHandle,
} from "./adapters/sqlite/storage-handle";
export type { SyncPauseState } from "./domain/vault-health/state";
export type { SyncRepairResult } from "./domain/vault-health/repair-policy";
export type { VaultOperations } from "./operations";
export type { EntrySession, SocketSession, VaultConnections } from "./application/ports/session";
export type {
  StorageStatusSnapshot,
  VaultPolicySnapshot,
  VaultStateLimits,
} from "./domain/vault-health/state";
export type { ContentRef, V3Mutation, V3CommitResult } from "./domain/replication/v3-mutation";
export type {
  ObjectQuery,
  MemberQuery,
  ManifestRead,
  RevisionRef,
} from "./domain/transfers/download";
export type { UploadPlan } from "./domain/transfers/upload";
export {
  VerifiedBlock,
  type DeferredBlock,
  type StreamingUpload,
} from "./application/transfers/ciphertext";
export type { UploadObject } from "./application/transfers/writes";
export {
  BLOCK_OVERHEAD,
  BLOCK_GET_BATCH,
  BLOCK_PUT_BATCH,
  MAX_BATCH_CHILDREN,
  V3_OBJECT_LIMITS,
} from "./domain/blobs/v3-objects";
export { metadataEnvelope, rejectOversizedMetadata } from "./domain/replication/metadata-envelope";
export { snapshotV3Mutation, MAX_COMMIT_MUTATIONS } from "./domain/replication/v3-mutation";
