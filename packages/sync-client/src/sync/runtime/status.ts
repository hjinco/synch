import { isOffline as detectOffline } from "../../http/network-status";
import type { SyncAutoLoopDeps } from "../scheduler/contracts";
import type { SyncEngineDeps } from "./contracts";

export function statusCallbacks(deps: SyncEngineDeps, stopPolling: () => void) {
  function setOnlineSyncStatus(status: "reconnecting" | "syncing") {
    deps.setSyncStatus(detectOffline(deps.isOffline) ? "offline" : status);
  }

  return {
    onConnectionStateChange: (state) => {
      deps.diagnostics.record({
        type: "connection_state_changed",
        state,
      });
      if (state === "reconnecting") {
        setOnlineSyncStatus("reconnecting");
        return;
      }

      if (state === "connecting") {
        setOnlineSyncStatus("syncing");
      }
    },
    onStorageStatusChange: (status) => deps.setStorageStatus(status),
    onPresenceUpdated: (update) => deps.onPresenceUpdated?.(update),
    onPresenceCleared: (presenceId) => deps.onPresenceCleared?.(presenceId),
    onPresenceAvailabilityChanged: (enabled) => deps.onPresenceAvailabilityChanged?.(enabled),
    onPresenceSessionReset: () => deps.onPresenceSessionReset?.(),
    onSyncScheduled: () => {
      deps.diagnostics.record({
        type: "work_scheduled",
        mode: "immediate",
      });
      setOnlineSyncStatus("syncing");
    },
    onSyncDeferred: () => {
      deps.diagnostics.record({
        type: "work_scheduled",
        mode: "deferred",
      });
      deps.setSyncStatus("pending");
    },
    onIdle: () => {
      deps.setSyncStatus("up_to_date");
    },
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
