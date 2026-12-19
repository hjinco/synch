import { checkBorrowedBudget, runtimeBudget, SyncContentRuntime } from "./content/runtime";
import { SyncRealtimeClient } from "./transport/realtime/client";
import { SyncRuntime as WasmRuntime } from "./wasm/bindings.js";
import type { SyncEngineDeps } from "./host/platform";
import { createRuntimeHost } from "./host/index";

/** Local aggregates from the engine's shared byte budget. */
export interface AdmissionMetrics {
  peakChargedBytes: number;
  peakRetainedBytes: number;
  peakPendingAdmissions: number;
  peakLegacyOverageBytes: number;
  peakExclusiveOverageBytes: number;
  admissionGrants: number;
  admissionWaits: number;
  admissionCancellations: number;
  cacheEvictions: number;
  stageTimings?: Record<"cpu" | "disk" | "readAndHash" | "http", {
    calls: number;
    waitMs: number;
    serviceMs: number;
  }>;
}

// Keep wasm-bindgen memory management out of the operations used by SyncRuntime.
export type SyncEngine = Pick<WasmRuntime,
  | "enableAdmissionMetrics" | "admissionMetrics"
  | "startScheduledSync" | "resumeScheduledSync" | "syncFiles" | "stopSession" | "disposeSession" | "drain"
  | "updateDeviceFileRules" | "reconcileAfterFileRuleChange" | "startWatching" | "requestReconcile" | "stopWatching"
  | "syncOnce" | "hasStore" | "attachVault" | "closeStore" | "dispose"
  | "readLocalVaultId" | "detachLocalVaultFromServer" | "registerVaultEvents"
  | "startAutoSync" | "stopAutoSync" | "syncNow" | "pullOnlyOnce"
  | "notifyLocalChange" | "waitForSyncWork"
  | "hasInFlightSyncWork" | "hasPendingMutations" | "listBlockedSyncFiles"
  | "reconcileOnce"
  | "invalidateDeviceFileRules" | "shouldSyncPath"
  | "getEntryIdForPath" | "getPathForEntryId" | "listEntryVersionsForPath" | "listDeletedEntries"
  | "previewEntryVersionForPath" | "restoreEntryVersionForPath" | "previewDeletedEntry"
  | "restoreDeletedEntries" | "purgeDeletedEntries"
  | "getPresenceEntryIds" | "getPresencePath" | "setPresenceWatch" | "updatePresence" | "clearPresence"
  | "setStorageStatusWatching"
>;

export function createSyncEngine(deps: SyncEngineDeps): SyncEngine {
  const { contentRuntime, maxBytesInFlight } = deps;
  if (contentRuntime) checkBorrowedBudget(contentRuntime[runtimeBudget], maxBytesInFlight);
  const ownsContent = !contentRuntime;
  const content = contentRuntime ?? new SyncContentRuntime({ maxBytesInFlight });
  const client = new SyncRealtimeClient({
    create: (url, protocols) => deps.createWebSocket
      ? deps.createWebSocket(url, protocols)
      : new WebSocket(url, protocols),
  });
  const host = createRuntimeHost(deps, content, client, async () => {
    if (ownsContent) await content.dispose();
  });
  return new WasmRuntime(host, content[runtimeBudget]);
}
