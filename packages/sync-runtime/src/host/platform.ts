import type { SyncConflictPolicy, SyncFileRules, VaultConfigSyncRules } from "../rules/types";
import type { RemoteVaultUnavailableError, SyncAccess } from "@synch/sync-transport/access";
import type { SyncContentRuntime, SyncContentRuntimeOptions } from "../content/content-runtime";
import type { SyncDiagnostics, SyncFailurePhase } from "../diagnostics/types";
import type { UserVisibleSyncProgress, UserVisibleSyncState } from "../diagnostics/user-visible-status";
import type { WebSocketFactory } from "../remote/realtime/protocol";
import type { OfflineDetector } from "@synch/sync-transport/http";
import type { PresenceUpdatedPush, SyncStorageStatus } from "../realtime-contracts";
import type { SyncVaultAdapter, SyncVaultFile } from "../vault/ports";
import type { LocalChangeEvent, LocalChangeResult } from "./local";

export type { ChangedFile, LocalChangeEvent } from "./local";

export type LocalFileEvent = { operation: "create" | "modify" | "rename" | "delete"; path: string; oldPath?: string };

export interface SyncChangeSourceContext {
  handleLocalChange(event: LocalChangeEvent, isCurrent?: () => boolean): Promise<LocalChangeResult>;
  hasActiveRemoteVaultSession: () => boolean;
  onError: (error: unknown, event?: LocalFileEvent) => void;
}

export interface SyncChangeSource {
  start(context: SyncChangeSourceContext): void;
}

export interface SyncVaultConfigSource {
  listFiles(): Promise<SyncVaultFile[]>;
}

export type SyncTerminalStopReason =
  | { type: "sync_paused"; error: Error }
  | { type: "remote_vault_unavailable"; error: RemoteVaultUnavailableError }
  | { type: "sync_history_mismatch"; error: Error }
  | { type: "storage_quota_exceeded" };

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
  diagnostics: SyncDiagnostics;
  shouldDeferSyncWork: () => boolean;
  hasActiveRemoteVaultSession: () => boolean;
  onSyncError: (error: unknown, phase: SyncFailurePhase) => void | Promise<void>;
  onSyncTerminalStop?: (reason: SyncTerminalStopReason) => void;
  setSyncStatus: (status: UserVisibleSyncState) => void;
  setStorageStatus: (status: SyncStorageStatus | null) => void;
  onPresenceUpdated?: (update: PresenceUpdatedPush) => void;
  onPresenceCleared?: (presenceId: string) => void;
  onPresenceAvailabilityChanged?: (enabled: boolean) => void;
  onPresenceSessionReset?: () => void;
  onLocalChangeQueued?: () => void;
  onStorageQuotaExceeded?: () => void | Promise<void>;
  onRemoteVaultUnavailable?: (
    error: RemoteVaultUnavailableError,
  ) => void | Promise<void>;
  isOffline?: OfflineDetector;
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
  onReconcileStatusChange?: (reconciling: boolean) => void;
  onBlockedSyncFilesChange?: () => void;
}
