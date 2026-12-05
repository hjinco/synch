import type { SyncConnectionState, SyncEngineContract } from "@synch/sync-engine";
import type { RemoteVaultUnavailableError } from "../../remote-vault/unavailable";
import type { PullMode } from "../pull/types";
import type { PushPendingMutationsOptions, PushPendingMutationsResult } from "../push/types";
import type { SyncTokenResponse } from "../remote/access/client";
import type { SyncRealtimeClient } from "../remote/realtime/client";
import type { PresenceUpdatedPush, SyncRealtimeSession, SyncStorageStatus } from "../remote/realtime/protocol";
import type { SyncCursorStore, SyncMutationStore } from "../store/ports";

export interface SyncAutoLoopDeps {
  engine: Pick<SyncEngineContract, "dispatch" | "status" | "localChange" | "beginBatch" | "advanceBatch" | "planRetry">;
  getApiBaseUrl: () => string;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => (SyncCursorStore & SyncMutationStore) | null;
  pushPendingMutations: (
    session: SyncRealtimeSession,
    shouldYield: () => boolean,
    options?: PushPendingMutationsOptions,
  ) => Promise<PushPendingMutationsResult>;
  unblockFileSizeBlockedMutations?: (
    session: SyncRealtimeSession,
  ) => Promise<number>;
  isDeferredEntry?: (id: string) => Promise<boolean>;
  hasNewlyIncludedFiles?: () => Promise<boolean>;
  pullOnce: (session: SyncRealtimeSession, mode?: PullMode) => Promise<unknown>;
  recoverEntryStates?: (session: SyncRealtimeSession, entryIds: string[]) => Promise<void>;
  realtimeClient: SyncRealtimeClientLike;
  pushDebounceMs?: number;
  reconnectDelayMs?: number;
  reconnectMaxDelayMs?: number;
  syncRetryBaseDelayMs?: number;
  syncRetryMaxDelayMs?: number;
  shouldDeferSyncWork?: () => boolean;
  onConnectionStateChange?: (state: SyncConnectionState) => void;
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

export type SyncTerminalStopReason =
  | { type: "sync_paused"; error: Error }
  | { type: "remote_vault_unavailable"; error: RemoteVaultUnavailableError }
  | { type: "sync_history_mismatch"; error: Error }
  | { type: "storage_quota_exceeded" };

export interface SyncRealtimeClientLike {
  openSession: SyncRealtimeClient["openSession"];
}

export function isCurrent(engine: Pick<SyncEngineContract, "status">, generation: number): boolean {
  const status = engine.status();
  return status.active && generation === status.generation;
}
