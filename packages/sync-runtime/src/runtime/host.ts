import { localStateErrors } from "../errors";
import { runtimeBudget, SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { pullHost } from "../host/downloads";
import { scanHost, eventIO, type EventSource } from "../host/local";
import { remoteHosts } from "../host/remote";
import { vaultIO } from "../host/files";
import { pushHost } from "../host/uploads";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { wasmPath } from "../rules/wasm-path";
import { socketIO } from "../scheduler/connection";
import { SyncEventGate } from "../vault/event-gate";
import { SyncRuntime as WasmRuntime } from "../bindings.js";
import type { SyncRuntimeDeps } from "../host/platform";

// Stable resources supplied once. Rust selects the store and socket for each operation.
export interface RuntimeHost extends ReturnType<typeof socketIO>, ReturnType<typeof remoteHosts> {
  staleLocal: typeof localStateErrors.staleLocal;
  isStaleLocal: typeof localStateErrors.isStaleLocal;
  app: SyncRuntimeDeps;
  scan: ReturnType<typeof scanHost>;
  push: ReturnType<typeof pushHost>;
  pull: ReturnType<typeof pullHost> | null;
  resolvePath?: (path: string) => Promise<string>;
  rules(): string;
  scanning(active: boolean): void;
  changed(): Error;
  registerVaultEvents(): void;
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
  | "notifyLocalChange" | "waitForLocalMutationWork" | "flushDebouncedPushAndWaitForInFlight"
  | "hasInFlightSyncWork" | "hasPendingMutations" | "refreshSyncProgress" | "listBlockedSyncFiles"
  | "reconcileOnce" | "hasPolledReconcileSources" | "refreshHiddenFolderReconcileTimer"
  | "invalidateDeviceFileRules" | "shouldSyncPath" | "reapplyAllowedRemoteVaultConfig"
  | "getEntryIdForPath" | "getPathForEntryId" | "listEntryVersionsForPath" | "listDeletedEntries"
  | "previewEntryVersionForPath" | "restoreEntryVersionForPath" | "previewDeletedEntry"
  | "restoreDeletedEntries" | "purgeDeletedEntries"
  | "setPresenceWatching" | "setPresenceWatchEntryIds" | "updatePresence" | "clearPresence"
  | "setStorageStatusWatching"
>;

// Callbacks capture the generated instance. Construction never calls the host.
export function createSyncRuntime(deps: SyncRuntimeDeps): SyncRuntime {
  const notifyLocalChange = () => runtime.notifyLocalChange();

  const blobClient = new SyncBlobClient(deps.authorizedRequests);
  const eventGate = new SyncEventGate();
  const rules = () => JSON.stringify({
    fileRules: deps.getSyncFileRules(),
    vaultConfigRules: deps.getVaultConfigSyncRules(),
    configDir: deps.getConfigDir(),
  });
  const ownsContent = !deps.contentRuntime;
  const content = deps.contentRuntime ?? new SyncContentRuntime({ maxBytesInFlight: deps.maxBytesInFlight, nativeFiles: deps.nativeFiles });
  const { vaultAdapter, vaultConfigSource } = deps;
  const lookupFile = vaultAdapter.lookupFile?.bind(vaultAdapter);
  const resolvePath = vaultAdapter.resolvePath?.bind(vaultAdapter) ??
    (lookupFile && (async (path: string) => (await lookupFile(path))?.path ?? path));
  const areSameFilePaths = vaultAdapter.areSameFilePaths?.bind(vaultAdapter);
  const notifyBlocked = () => deps.onBlockedSyncFilesChange?.();
  const shared = {
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    vaultAdapter,
    getSyncToken: () => deps.getSyncToken(),
    contentRuntime: content,
    diagnostics: deps.diagnostics,
    blobClient,
    onConflict: (event: Parameters<SyncRuntimeDeps["notifySyncConflict"]>[0]) => deps.notifySyncConflict(event),
    eventGate,
    areSameFilePaths,
    lookupFile,
  };
  const vault = vaultIO(shared);
  const pull = pullHost({
    ...shared,
    onLocalMutationQueued: notifyLocalChange,
    getConflictPolicy: deps.getConflictPolicy,
    onRemoteStatesChange: notifyBlocked,
    onRollbackDetected: (event) => deps.notifyRollbackDetected(event),
    ...fileSyncDiagnostics(deps.diagnostics, "download"),
  }, vault);

  const scan = scanHost({
    ...shared,
    scanner: {
      lookupFile,
      areSameFilePaths,
      isExcludedPath: vaultAdapter.isExcludedPath?.bind(vaultAdapter),
      listFiles: async () => [...await vaultAdapter.listFiles(), ...await vaultConfigSource.listFiles()],
    },
  });
  const events: EventSource = {
    path: wasmPath,
    localOnly: !!vaultAdapter.isExcludedPath,
    open: file => eventIO(shared, file),
    queued(change) {
      deps.diagnostics.record({ type: "local_file_queued", source: "event", ...change });
      notifyLocalChange();
    },
  };

  const push = pushHost({
    ...shared,
    fileReader: vaultAdapter,
    conflictFileWriter: vaultAdapter,
    onBlockedSyncFilesChange: notifyBlocked,
    ...fileSyncDiagnostics(deps.diagnostics, "upload"),
  });
  const client = new SyncRealtimeClient({
    create: (url, protocols) => deps.createWebSocket
      ? deps.createWebSocket(url, protocols)
      : new WebSocket(url, protocols),
  });
  const io: RuntimeHost = {
    app: deps,
    ...localStateErrors,
    ...socketIO(deps, client),
    scan, push, pull,
    resolvePath,
    rules,
    scanning: active => deps.onReconcileStatusChange?.(active),
    changed: () => new DeviceFileRulesChangedError(),
    ...remoteHosts(shared, vault),
    registerVaultEvents() {
      deps.changeSource.start({
        handleLocalChange: async (event, isCurrent) => runtime.handleLocalChange(events, event, isCurrent),
        hasActiveRemoteVaultSession: () => !runtime.disposed && deps.hasActiveRemoteVaultSession(),
        onError(error, event) {
          if (event) deps.diagnostics.record({
            type: "file_sync_failed", direction: "local", ...event, reason: "queue_failed",
          });
          void deps.onSyncError(error, "sync_event_handling");
        },
      });
    },
    async release() {
      if (ownsContent) await content.dispose();
    },
  };
  const runtime: WasmRuntime = new WasmRuntime(io, deps.maxBytesInFlight, deps.contentRuntime?.[runtimeBudget]);
  return runtime;
}
