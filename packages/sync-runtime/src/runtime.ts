import { runtimeBudget, SyncContentRuntime } from "./content/runtime";
import { SyncRealtimeClient } from "./transport/realtime/client";
import { SyncRuntime as WasmRuntime } from "./wasm/bindings.js";
import type { SyncRuntimeDeps } from "./host/platform";
import { createRuntimeHost } from "./host/index";

// Only application operations belong here. Host callbacks and wasm-bindgen
// memory management stay internal even when the generated class gains methods.
export type SyncRuntime = Pick<WasmRuntime,
  | "setStore" | "hasStore" | "detachStore" | "closeStore" | "dispose"
  | "readLocalVaultId" | "detachLocalVaultFromServer" | "registerVaultEvents"
  | "startAutoSync" | "stopAutoSync" | "resumeAutoSyncConnection" | "syncNow" | "pullOnlyOnce"
  | "notifyLocalChange" | "waitForLocalMutationWork" | "waitForSyncWork" | "flushDebouncedPushAndWaitForInFlight"
  | "hasInFlightSyncWork" | "hasPendingMutations" | "refreshSyncProgress" | "listBlockedSyncFiles"
  | "reconcileOnce" | "hasPolledReconcileSources" | "refreshHiddenFolderReconcileTimer"
  | "invalidateDeviceFileRules" | "shouldSyncPath" | "reapplyAllowedRemoteVaultConfig"
  | "getEntryIdForPath" | "getPathForEntryId" | "listEntryVersionsForPath" | "listDeletedEntries"
  | "previewEntryVersionForPath" | "restoreEntryVersionForPath" | "previewDeletedEntry"
  | "restoreDeletedEntries" | "purgeDeletedEntries"
  | "setPresenceWatching" | "setPresenceWatchEntryIds" | "updatePresence" | "clearPresence"
  | "setStorageStatusWatching"
>;

export function createSyncRuntime(deps: SyncRuntimeDeps): SyncRuntime {
  const ownsContent = !deps.contentRuntime;
  const content = deps.contentRuntime ?? new SyncContentRuntime({ maxBytesInFlight: deps.maxBytesInFlight, nativeFiles: deps.nativeFiles });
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
