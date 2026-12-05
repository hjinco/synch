import type { SyncEngineContract, SyncConflictPolicy, SyncFileRules, VaultConfigSyncRules } from "@synch/sync-engine";
import type { OfflineDetector } from "../../http/network-status";
import type { HttpClient } from "../../http/request";
import type { RemoteVaultUnavailableError } from "../../remote-vault/unavailable";
import type { SyncContentRuntime, SyncContentRuntimeOptions } from "../content/content-runtime";
import type { SyncDiagnostics, SyncFailurePhase } from "../diagnostics/types";
import type { UserVisibleSyncProgress, UserVisibleSyncState } from "../diagnostics/user-visible-status";
import type { SyncTokenResponse } from "../remote/access/client";
import type { PresenceUpdatedPush, SyncStorageStatus, WebSocketFactory } from "../remote/realtime/protocol";
import type { SyncTerminalStopReason } from "../scheduler/contracts";
import type { SyncVaultAdapter } from "../vault/ports";
import type { SyncChangeSource } from "./change-source";
import type { SyncVaultConfigSource } from "./vault-config-source";

export interface SyncRuntimeDeps {
  /** One per runtime. The runtime disposes the supplied engine when its work finishes. */
  engine?: SyncEngineContract;
  /** Caller-owned when supplied; otherwise SyncRuntime creates and disposes it. */
  contentRuntime?: SyncContentRuntime;
  maxBytesInFlight?: number;
  nativeFiles?: SyncContentRuntimeOptions["nativeFiles"];
  vaultAdapter: SyncVaultAdapter;
  vaultConfigSource: SyncVaultConfigSource;
  httpClient: HttpClient;
  changeSource: SyncChangeSource;
  getConfigDir: () => string;
  createWebSocket?: WebSocketFactory["create"];
  getApiBaseUrl: () => string;
  getSyncToken: () => Promise<SyncTokenResponse>;
  invalidateSyncToken: () => void;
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
