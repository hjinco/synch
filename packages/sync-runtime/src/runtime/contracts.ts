import type { SyncConflictPolicy, SyncFileRules, VaultConfigSyncRules } from "../rules/types";
import type { OfflineDetector } from "@synch/sync-transport/http";
import type { RemoteVaultUnavailableError, SyncAccess } from "@synch/sync-transport/access";
import type { SyncContentRuntime, SyncContentRuntimeOptions } from "../content/content-runtime";
import type { SyncDiagnostics, SyncFailurePhase } from "../diagnostics/types";
import type { UserVisibleSyncProgress, UserVisibleSyncState } from "../diagnostics/user-visible-status";
import type { PresenceUpdatedPush, SyncStorageStatus } from "../realtime-contracts";
import type { WebSocketFactory } from "../remote/realtime/protocol";
import type { SyncTerminalStopReason } from "../scheduler/contracts";
import type { SyncVaultAdapter } from "../vault/ports";
import type { SyncChangeSource } from "./change-source";
import type { SyncVaultConfigSource } from "./vault-config-source";

export interface SyncRuntimeDeps extends SyncAccess {
  /** Caller-owned when supplied; otherwise SyncRuntime creates and disposes it. */
  contentRuntime?: SyncContentRuntime;
  maxBytesInFlight?: number;
  nativeFiles?: SyncContentRuntimeOptions["nativeFiles"];
  vaultAdapter: SyncVaultAdapter;
  vaultConfigSource: SyncVaultConfigSource;
  changeSource: SyncChangeSource;
  getConfigDir: () => string;
  createWebSocket?: WebSocketFactory["create"];
  getRemoteVaultKey: () => Uint8Array;
  getConflictPolicy?: () => SyncConflictPolicy;
  getSyncFileRules: () => SyncFileRules;
  getVaultConfigSyncRules: () => VaultConfigSyncRules;
  shouldDeferSyncWork: () => boolean;
  hasActiveRemoteVaultSession: () => boolean;
  diagnostics: SyncDiagnostics;
  onSyncError: (error: unknown, phase: SyncFailurePhase) => void | Promise<void>;
  onSyncTerminalStop?: (reason: SyncTerminalStopReason) => void;
  notifySyncConflict: (event: {
    op: "upsert" | "delete";
    reason?: "local_pending_mutation" | "remote_path_collision";
    originalPath: string;
    conflictPath: string | null;
  }) => void;
  notifyRollbackDetected: (event: {
    entryId: string;
    path: string | null;
    localRevision: number;
    remoteRevision: number;
  }) => void;
  setSyncProgress: (progress: UserVisibleSyncProgress | null) => void;
  setSyncStatus: (status: UserVisibleSyncState) => void;
  onReconcileStatusChange?: (reconciling: boolean) => void;
  setStorageStatus: (status: SyncStorageStatus | null) => void;
  onPresenceUpdated?: (update: PresenceUpdatedPush) => void;
  onPresenceCleared?: (presenceId: string) => void;
  onPresenceAvailabilityChanged?: (enabled: boolean) => void;
  onPresenceSessionReset?: () => void;
  onBlockedSyncFilesChange?: () => void;
  onLocalChangeQueued?: () => void;
  onStorageQuotaExceeded?: () => void | Promise<void>;
  onRemoteVaultUnavailable?: (
    error: RemoteVaultUnavailableError,
  ) => void | Promise<void>;
  isOffline?: OfflineDetector;
}
