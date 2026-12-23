import type { ConflictNotice, PullRollbackEvent } from "./events";
import type { SyncConflictPolicy, SyncFileRules, VaultConfigSyncRules } from "../rules/types";
import type { RemoteVaultUnavailableError, SyncAccess } from "@synch/sync-transport/access";
import type { SyncContentRuntime, SyncContentRuntimeOptions } from "../content/runtime";
import type { SyncDiagnostics, SyncFailurePhase } from "../diagnostics/types";
import type {
  UserVisibleSyncProgress,
  UserVisibleSyncState,
} from "../diagnostics/user-visible-status";
import type { WebSocketFactory } from "../transport/realtime/protocol";
import type { OfflineDetector } from "@synch/sync-transport/http";
import type { PresenceUpdatedPush, SyncStorageStatus } from "../transport/realtime/contracts";
import type { SyncVaultAdapter, SyncVaultFile } from "./vault-ports";
import type { LocalChangeEvent, LocalChangeResult } from "./local";

export type { ChangedFile, LocalChangeEvent } from "./local";

export type LocalFileEvent = {
  operation: "create" | "modify" | "rename" | "delete";
  path: string;
  oldPath?: string;
};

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
  | { type: "update_required"; error: Error }
  | { type: "sync_paused"; error: Error }
  | { type: "remote_vault_unavailable"; error: RemoteVaultUnavailableError }
  | { type: "sync_history_mismatch"; error: Error }
  | { type: "storage_quota_exceeded" };

export interface SyncEngineDeps extends SyncAccess {
  /** Caller-owned when supplied; otherwise SyncRuntime creates and disposes it. */
  contentRuntime?: SyncContentRuntime;
  maxBytesInFlight?: number;
  /** Select the scheduler for an engine-owned budget. Borrowed runtimes keep their own policy. */
  adaptiveProfile?: SyncContentRuntimeOptions["adaptiveProfile"];
  vaultAdapter: SyncVaultAdapter;
  vaultConfigSource: SyncVaultConfigSource;
  changeSource: SyncChangeSource;
  getConfigDir: () => string;
  readDeployment: (base: string) => Promise<"v2" | "v3" | "unknown">;
  confirmDeployment: (base: string, observed: "v2" | "v3") => Promise<"v2" | "v3">;
  clientInfo?: { type: "obsidian-plugin" | "cli"; version: string };
  createWebSocket?: WebSocketFactory["create"];
  getRemoteVaultKey: () => Uint8Array;
  getConflictPolicy?: () => SyncConflictPolicy;
  /** Both rule getters return new objects when any value (including nested folders) changes. */
  immutableRuleSnapshots?: boolean;
  getSyncFileRules: () => SyncFileRules;
  getVaultConfigSyncRules: () => VaultConfigSyncRules;
  diagnostics: SyncDiagnostics;
  getSyncIntervalMs?: () => number;
  canSync?: () => boolean;
  onPendingChange?: () => void;
  shouldDeferSyncWork?: () => boolean;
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
  onRemoteVaultUnavailable?: (error: RemoteVaultUnavailableError) => void | Promise<void>;
  isOffline?: OfflineDetector;
  notifySyncConflict: (event: ConflictNotice) => void;
  notifyRollbackDetected: (event: PullRollbackEvent) => void;
  setSyncProgress: (progress: UserVisibleSyncProgress | null) => void;
  onReconcileStatusChange?: (reconciling: boolean) => void;
  onBlockedSyncFilesChange?: () => void;
}
