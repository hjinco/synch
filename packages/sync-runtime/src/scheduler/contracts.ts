import type { RemoteVaultUnavailableError, SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncPipeline, TerminalError } from "../wasm/scheduler-ports";
import type { SyncRealtimeClient } from "../remote/realtime/client";
import type { PresenceUpdatedPush, SyncRealtimeSession, SyncStorageStatus } from "../realtime-contracts";
import type { SyncCursorStore, SyncMutationStore } from "../store/ports";

export interface SyncAutoLoopDeps {
  polling?: {
    enabled(): boolean;
    ready(): boolean;
    reconcile(): Promise<{ filesQueuedForUpsert: number; filesQueuedForDelete: number }>;
    notify(): void;
    onError(error: unknown): void;
  };
  getApiBaseUrl: () => string;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => (SyncCursorStore & SyncMutationStore) | null;
  pipeline: SyncPipeline;
  unblockFileSizeBlockedMutations?: (
    session: SyncRealtimeSession,
  ) => Promise<number>;
  isDeferredEntry?: (id: string) => Promise<boolean>;
  hasNewlyIncludedFiles?: () => Promise<boolean>;
  realtimeClient: SyncRealtimeClientLike;
  pushDebounceMs?: number;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  syncRetryBaseDelayMs?: number;
  syncRetryMaxDelayMs?: number;
  shouldDeferSyncWork?: () => boolean;
  onConnectionStateChange?: (state: "connecting" | "live" | "reconnecting") => void;
  onStorageStatusChange?: (status: SyncStorageStatus | null) => void;
  onPresenceUpdated?: (update: PresenceUpdatedPush) => void;
  onPresenceCleared?: (presenceId: string) => void;
  onPresenceAvailabilityChanged?: (enabled: boolean) => void;
  onPresenceSessionReset?: () => void;
  onSyncScheduled?: () => void;
  onSyncDeferred?: () => void;
  onIdle?: () => void;
  onRetryScheduled?: (input: { attempt: number; delayMs: number }) => void;
  onError?: (error: unknown) => void;
  onTerminalStop?: (reason: SyncTerminalStopReason) => void;
  onRemoteVaultUnavailable?: (error: RemoteVaultUnavailableError) => void | Promise<void>;
  onStorageQuotaExceeded?: () => void | Promise<void>;
}

export type SyncStopScope = "auto-sync" | "all-sessions";

export type SyncTerminalStopReason = TerminalError | { type: "storage_quota_exceeded" };

export interface SyncRealtimeClientLike {
  openSession: SyncRealtimeClient["openSession"];
}
