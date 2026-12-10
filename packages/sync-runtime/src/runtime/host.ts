import { vaultPlatform, type VaultPlatform } from "../host/vault";
import { localStateErrors } from "../errors";
import { runtimeBudget, SyncContentRuntime } from "../content/content-runtime";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { socketIO, type SessionClient } from "../host/connection";
import { SyncRuntime as WasmRuntime } from "../bindings.js";
import type { SyncChangeSourceContext, SyncRuntimeDeps } from "../host/platform";

// Stable resources supplied once. Rust selects the store and socket for each operation.
export interface RuntimeHost extends ReturnType<typeof socketIO> {
  staleLocal: typeof localStateErrors.staleLocal;
  isStaleLocal: typeof localStateErrors.isStaleLocal;
  app: SyncRuntimeDeps;
  vault: VaultPlatform;
  resolvePath?: (path: string) => Promise<string>;
  rules(): string;
  scanning(active: boolean): void;
  changed(): Error;
  registerVaultEvents(handleLocalChange: SyncChangeSourceContext["handleLocalChange"], isOpen: () => boolean): void;
  release(): Promise<void>;
  debounce?: number;
  retryBase?: number;
  retryMax?: number;
  base?: number;
  max?: number;
}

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

export function createRuntimeHost(
  deps: SyncRuntimeDeps,
  content: SyncContentRuntime,
  client: SessionClient,
  release: RuntimeHost["release"],
): RuntimeHost {
  const rules = () => JSON.stringify({
    fileRules: deps.getSyncFileRules(),
    vaultConfigRules: deps.getVaultConfigSyncRules(),
    configDir: deps.getConfigDir(),
  });
  const { vaultAdapter } = deps;
  const lookupFile = vaultAdapter.lookupFile?.bind(vaultAdapter);
  const resolvePath = vaultAdapter.resolvePath?.bind(vaultAdapter) ??
    (lookupFile && (async (path: string) => (await lookupFile(path))?.path ?? path));
  const vault = vaultPlatform(deps, content);
  return {
    app: deps,
    ...localStateErrors,
    ...socketIO(deps, client),
    vault,
    resolvePath,
    rules,
    scanning: active => deps.onReconcileStatusChange?.(active),
    changed: () => new DeviceFileRulesChangedError(),
    registerVaultEvents(handleLocalChange, isOpen) {
      deps.changeSource.start({
        handleLocalChange,
        hasActiveRemoteVaultSession: () => isOpen() && deps.hasActiveRemoteVaultSession(),
        onError(error, event) {
          if (event) deps.diagnostics.record({
            type: "file_sync_failed", direction: "local", ...event, reason: "queue_failed",
          });
          void deps.onSyncError(error, "sync_event_handling");
        },
      });
    },
    release,
  };
}
