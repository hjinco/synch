import type { EngineRuntime } from "../ports/runtime";
import type { StorageStatusSnapshot } from "../../domain/vault-health/state";

export function createStorageStatusBroadcast(
  { scheduleTimer, reportError }: Pick<EngineRuntime, "scheduleTimer" | "reportError">,
  readStatus: () => StorageStatusSnapshot,
  broadcast: (update: { storageStatus: StorageStatusSnapshot }) => void,
  delayMs = 300,
) {
  let cancel: (() => void) | null = null;
  function flush() {
    cancel = null;
    try {
      broadcast({ storageStatus: readStatus() });
    } catch (error) {
      reportError("[sync-coordinator] storage status broadcast failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    notifyStorageStatusChanged(this: void) {
      if (cancel) return;
      if (delayMs <= 0) flush();
      else cancel = scheduleTimer(flush, delayMs);
    },
    dispose(this: void) {
      cancel?.();
      cancel = null;
    },
  };
}
