import type { ConflictNotice, FileSyncEvent, PullRollbackEvent, SyncFailurePhase } from "./events";
import type { SyncConflictPolicy, SyncFileRules, VaultConfigSyncRules } from "../rules/types";
import type { RemoteVaultUnavailableError, SyncAccess } from "@synch/sync-transport/access";
import type { SyncContentRuntime, SyncContentRuntimeOptions } from "../content/runtime";
import type { SyncRecording } from "./trace";
import type { UserVisibleSyncProgress, UserVisibleSyncState } from "./status";
import type { WebSocketFactory } from "../transport/realtime/protocol";
import type { OfflineDetector } from "@synch/sync-transport/http";
import type { PresenceUpdatedPush, SyncStorageStatus } from "../transport/realtime/contracts";
import type { SyncVaultAdapter, SyncVaultFile } from "./vault-ports";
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
  | { type: "commit_rejected"; error: Error }
  | { type: "update_required"; error: Error }
  | { type: "sync_paused"; error: Error }
  | { type: "remote_vault_unavailable"; error: RemoteVaultUnavailableError }
  | { type: "sync_history_mismatch"; error: Error }
  | { type: "storage_quota_exceeded" };

interface RuntimeResources {
  /** Caller-owned when supplied; otherwise SyncRuntime creates and disposes it. */
  contentRuntime?: SyncContentRuntime;
  maxBytesInFlight?: number;
  /** Select the scheduler for an engine-owned budget. Borrowed runtimes keep their own policy. */
  adaptiveProfile?: SyncContentRuntimeOptions["adaptiveProfile"];
}

interface RuntimeVault {
  vaultAdapter: SyncVaultAdapter;
  vaultConfigSource: SyncVaultConfigSource;
  changeSource: SyncChangeSource;
  getConfigDir: () => string;
}

interface RuntimeConnection {
  readDeployment: (base: string) => Promise<"v2" | "v3" | "unknown">;
  confirmDeployment: (base: string, observed: "v2" | "v3") => Promise<"v2" | "v3">;
  clientInfo?: { type: "obsidian-plugin" | "cli"; version: string };
  createWebSocket?: WebSocketFactory["create"];
}

interface RuntimeSession {
  getRemoteVaultKey: () => Uint8Array;
  hasActiveRemoteVaultSession: () => boolean;
  getSyncIntervalMs?: () => number;
  canSync?: () => boolean;
  isOffline?: OfflineDetector;
}

interface RuntimeRules {
  getConflictPolicy?: () => SyncConflictPolicy;
  /** Both rule getters return new objects when any value (including nested folders) changes. */
  immutableRuleSnapshots?: boolean;
  getSyncFileRules: () => SyncFileRules;
  getVaultConfigSyncRules: () => VaultConfigSyncRules;
}

interface RuntimeEvents {
  onFileSync?: (event: FileSyncEvent) => void;
  onPendingChange?: () => void;
  onSyncError: (error: unknown, phase: SyncFailurePhase) => void | Promise<void>;
  onSyncTerminalStop?: (reason: SyncTerminalStopReason) => void;
  setSyncStatus: (status: UserVisibleSyncState) => void;
  setStorageStatus: (status: SyncStorageStatus | null) => void;
  onStorageQuotaExceeded?: () => void | Promise<void>;
  onRemoteVaultUnavailable?: (
    error: RemoteVaultUnavailableError,
  ) => void | Promise<void>;
  notifySyncConflict: (event: ConflictNotice) => void;
  notifyRollbackDetected: (event: PullRollbackEvent) => void;
  setSyncProgress: (progress: UserVisibleSyncProgress | null) => void;
  onReconcileStatusChange?: (reconciling: boolean) => void;
  onBlockedSyncFilesChange?: () => void;
}

export interface SyncPresenceEvents {
  onUpdated(update: PresenceUpdatedPush): void;
  onCleared(presenceId: string): void;
  onAvailabilityChanged(enabled: boolean): void;
  onReset(): void;
}

export interface SyncRuntimeDeps {
  access: SyncAccess;
  connection: RuntimeConnection;
  vault: RuntimeVault;
  session: RuntimeSession;
  rules: RuntimeRules;
  resources?: RuntimeResources;
  trace?: SyncRecording;
  events: RuntimeEvents;
  presence?: Partial<SyncPresenceEvents>;
}

export interface SyncEngineDeps extends SyncAccess, RuntimeConnection, RuntimeVault, RuntimeSession,
  RuntimeRules, RuntimeResources, RuntimeEvents {
  onPresenceUpdated?: SyncPresenceEvents["onUpdated"];
  onPresenceCleared?: SyncPresenceEvents["onCleared"];
  onPresenceAvailabilityChanged?: SyncPresenceEvents["onAvailabilityChanged"];
  onPresenceSessionReset?: SyncPresenceEvents["onReset"];
  trace?: SyncRecording;
  shouldDeferSyncWork?: () => boolean;
  onLocalChangeQueued?: () => void;
}

// The engine calls these functions outside their group. Select only each group's
// own contract so a host with extra fields cannot override another group's policy.
export function toEngineDeps({
  access, connection, vault, session, rules, resources, trace, events, presence,
}: SyncRuntimeDeps): SyncEngineDeps {
  return {
    getApiBaseUrl: access.getApiBaseUrl.bind(access),
    getSyncToken: access.getSyncToken.bind(access),
    authorizedRequests: access.authorizedRequests,
    readDeployment: connection.readDeployment.bind(connection),
    confirmDeployment: connection.confirmDeployment.bind(connection),
    clientInfo: connection.clientInfo,
    createWebSocket: connection.createWebSocket?.bind(connection),

    vaultAdapter: vault.vaultAdapter,
    vaultConfigSource: vault.vaultConfigSource,
    changeSource: vault.changeSource,
    getConfigDir: vault.getConfigDir.bind(vault),
    getRemoteVaultKey: session.getRemoteVaultKey.bind(session),
    hasActiveRemoteVaultSession: session.hasActiveRemoteVaultSession.bind(session),
    getSyncIntervalMs: session.getSyncIntervalMs?.bind(session),
    canSync: session.canSync?.bind(session),
    isOffline: session.isOffline?.bind(session),

    getConflictPolicy: rules.getConflictPolicy?.bind(rules),
    immutableRuleSnapshots: rules.immutableRuleSnapshots,
    getSyncFileRules: rules.getSyncFileRules.bind(rules),
    getVaultConfigSyncRules: rules.getVaultConfigSyncRules.bind(rules),
    contentRuntime: resources?.contentRuntime,
    maxBytesInFlight: resources?.maxBytesInFlight,
    adaptiveProfile: resources?.adaptiveProfile,

    trace,
    onFileSync: events.onFileSync?.bind(events),
    onPendingChange: events.onPendingChange?.bind(events),
    onSyncError: events.onSyncError.bind(events),
    onSyncTerminalStop: events.onSyncTerminalStop?.bind(events),
    setSyncStatus: events.setSyncStatus.bind(events),
    setStorageStatus: events.setStorageStatus.bind(events),
    onStorageQuotaExceeded: events.onStorageQuotaExceeded?.bind(events),
    onRemoteVaultUnavailable: events.onRemoteVaultUnavailable?.bind(events),
    notifySyncConflict: events.notifySyncConflict.bind(events),
    notifyRollbackDetected: events.notifyRollbackDetected.bind(events),
    setSyncProgress: events.setSyncProgress.bind(events),
    onReconcileStatusChange: events.onReconcileStatusChange?.bind(events),
    onBlockedSyncFilesChange: events.onBlockedSyncFilesChange?.bind(events),

    onPresenceUpdated: presence?.onUpdated?.bind(presence),
    onPresenceCleared: presence?.onCleared?.bind(presence),
    onPresenceAvailabilityChanged: presence?.onAvailabilityChanged?.bind(presence),
    onPresenceSessionReset: presence?.onReset?.bind(presence),
  };
}
