import { isOffline as detectOffline } from "@synch/sync-transport/http";
import type { SyncAutoLoopDeps } from "../scheduler/contracts";
import type { SyncRuntimeDeps } from "./contracts";

export function statusCallbacks(deps: SyncRuntimeDeps, stopPolling: () => void) {
  function setOnlineSyncStatus(status: "reconnecting" | "syncing") {
    deps.setSyncStatus(detectOffline(deps.isOffline) ? "offline" : status);
  }

  function schedule(mode: "immediate" | "deferred") {
    deps.diagnostics.record({ type: "work_scheduled", mode });
    if (mode === "deferred") deps.setSyncStatus("pending");
    else setOnlineSyncStatus("syncing");
  }

  return {
    onConnectionStateChange: (state) => {
      deps.diagnostics.record({ type: "connection_state_changed", state });
      if (state === "reconnecting") setOnlineSyncStatus("reconnecting");
      if (state === "connecting") setOnlineSyncStatus("syncing");
    },
    onStorageStatusChange: (status) => deps.setStorageStatus(status),
    onPresenceUpdated: (update) => deps.onPresenceUpdated?.(update),
    onPresenceCleared: (presenceId) => deps.onPresenceCleared?.(presenceId),
    onPresenceAvailabilityChanged: (enabled) => deps.onPresenceAvailabilityChanged?.(enabled),
    onPresenceSessionReset: () => deps.onPresenceSessionReset?.(),
    onSyncScheduled: () => schedule("immediate"),
    onSyncDeferred: () => schedule("deferred"),
    onIdle: () => deps.setSyncStatus("up_to_date"),
    onError: (error) => {
      void deps.onSyncError(error, "auto_sync");
    },
    onTerminalStop: (reason) => {
      stopPolling();
      deps.onSyncTerminalStop?.(reason);
    },
    onRetryScheduled: ({ attempt, delayMs }) => {
      deps.diagnostics.record({
        type: "retry_scheduled",
        attempt,
        delayMs,
      });
    },
    onRemoteVaultUnavailable: async (error) => {
      await deps.onRemoteVaultUnavailable?.(error);
    },
    onStorageQuotaExceeded: async () => {
      deps.diagnostics.record({
        type: "storage_quota_exceeded",
      });
      await deps.onStorageQuotaExceeded?.();
    },
  } satisfies Partial<SyncAutoLoopDeps>;
}
