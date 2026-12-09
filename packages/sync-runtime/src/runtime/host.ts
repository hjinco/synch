import type { SyncRuntime as WasmSyncRuntime } from "../bindings.js";
import { SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import { pullHost } from "../host/downloads";
import { scanHost, eventIO, type EventSource } from "../host/local";
import { configIO } from "../host/remote";
import { pushHost } from "../host/uploads";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { wasmPath } from "../rules/wasm-path";
import { historyIO, socketIO, type HistoryIO } from "../scheduler/connection";
import { SyncEventGate } from "../vault/event-gate";
import { foldVaultPath } from "../vault/path-aliases";
import { stateStore } from "../state/coordination";
import { wasmRuntime } from "../wasm";
import type { SyncRuntimeDeps } from "../host/platform";
import type { SyncStore } from "../store/ports";

// Stable resources supplied once. Rust selects the store and socket for each operation.
export interface RuntimeHost extends ReturnType<typeof socketIO> {
  app: SyncRuntimeDeps;
  scan: ReturnType<typeof scanHost>;
  push: ReturnType<typeof pushHost>;
  pull: Pick<ReturnType<typeof pullHost>, "options" | "open">;
  rules(): string;
  begin(kind: "pull" | "push" | "local"): ReturnType<SyncActivityReporter["begin"]>;
  scanning(active: boolean): void;
  journal(store: SyncStore): import("../host/journal").Journal | undefined;
  changed(): Error;
  config(): ReturnType<typeof configIO>;
  selection(store: SyncStore): import("../host/downloads").SelectionIO | undefined;
  owners: typeof stateStore;
  history(): HistoryIO;
  registerVaultEvents(): void;
  refreshSyncProgress(): Promise<void>;
  release(): Promise<void>;
  debounce?: number;
  retryBase?: number;
  retryMax?: number;
  base?: number;
  max?: number;
}

// Callbacks capture the generated instance. Construction never calls the host.
export function createSyncRuntime(deps: SyncRuntimeDeps): WasmSyncRuntime {
  const getStore = () => runtime.store ?? null;
  function requireStore() {
    const store = getStore();
    if (!store) throw new Error("Local sync store is not initialized.");
    return store;
  }
  const notifyLocalChange = () => runtime.notifyLocalChange();

  const blobClient = new SyncBlobClient(deps.authorizedRequests);
  const eventGate = new SyncEventGate();
  const rules = () => JSON.stringify({
    fileRules: deps.getSyncFileRules(),
    vaultConfigRules: deps.getVaultConfigSyncRules(),
    configDir: deps.getConfigDir(),
  });
  const includes = (path: string) => runtime.shouldSyncPath(path);
  const activity = new SyncActivityReporter({
    setProgress: (progress) => deps.setSyncProgress(progress),
    getBaselineProgress: async () => await getStore()?.countSyncProgress() ?? { completedEntries: 0, totalEntries: 0 },
  });
  const ownsContent = !deps.contentRuntime;
  const content = deps.contentRuntime ?? new SyncContentRuntime({ maxBytesInFlight: deps.maxBytesInFlight, nativeFiles: deps.nativeFiles });
  const { vaultAdapter, vaultConfigSource } = deps;
  const lookupFile = vaultAdapter.lookupFile?.bind(vaultAdapter);
  const resolvePath = vaultAdapter.resolvePath?.bind(vaultAdapter) ??
    (lookupFile && (async (path: string) => (await lookupFile(path))?.path ?? path));
  const isExcludedAlias = (path: string) => {
    if (!resolvePath) return false;
    return runtime.aliasExclusion(path, foldVaultPath)
      ?? resolvePath(path).then(stored => !includes(stored));
  };
  const areSameFilePaths = vaultAdapter.areSameFilePaths?.bind(vaultAdapter);
  const isDeviceFileExcluded = (path: string) => !!getStore()?.deferredFiles &&
    runtime.excludedByDevice(path);
  const notifyBlocked = () => deps.onBlockedSyncFilesChange?.();
  const shared = {
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    vaultAdapter,
    isExcludedAlias,
    getSyncToken: () => deps.getSyncToken(),
    contentRuntime: content,
    diagnostics: deps.diagnostics,
    blobClient,
    onConflict: (event: Parameters<SyncRuntimeDeps["notifySyncConflict"]>[0]) => deps.notifySyncConflict(event),
    eventGate,
    areSameFilePaths,
    lookupFile,
  };
  const { journal, selection, ...pull } = pullHost({
    ...shared,
    isDeviceFileExcluded: path => isDeviceFileExcluded(path) || isExcludedAlias(path),
    onLocalMutationQueued: notifyLocalChange,
    getDeviceFileRulesVersion: () => runtime.version || undefined,
    getConflictPolicy: deps.getConflictPolicy,
    onRemoteStatesChange: notifyBlocked,
    shouldApplyRemotePath: (path, deleted) =>
      runtime.acceptRemote(path, deleted),
    shouldUseLatestRemoteVersion: path => runtime.preferRemote(path),
    onRollbackDetected: (event) => deps.notifyRollbackDetected(event),
    ...fileSyncDiagnostics(deps.diagnostics, "download"),
  });

  const scan = scanHost({
    ...shared,
    isDeviceFileExcluded,
    shouldSyncPath: includes,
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
    open: file => eventIO(shared, requireStore(), file),
    queued(change) {
      deps.diagnostics.record({ type: "local_file_queued", source: "event", ...change });
      notifyLocalChange();
    },
  };

  const push = pushHost({
    ...shared,
    getDeviceFileRulesVersion: () => runtime.version,
    fileReader: vaultAdapter,
    isDeviceFileExcluded: path => runtime.excludesUpload(path, !!getStore()?.deferredFiles),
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
    ...socketIO(deps, () => runtime, client),
    scan, push, pull,
    journal, selection,
    rules,
    begin: kind => activity.begin(kind),
    scanning: active => deps.onReconcileStatusChange?.(active),
    changed: () => new DeviceFileRulesChangedError(),
    config: () => configIO(requireStore(), rules, shared),
    owners: stateStore,
    history: () => historyIO({ ...shared, getStore: requireStore }),
    refreshSyncProgress: () => activity.refreshBaseline(),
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
      try {
        await blobClient.dispose();
      } finally {
        if (ownsContent) await content.dispose();
      }
    },
  };
  const { SyncRuntime } = wasmRuntime();
  const runtime: WasmSyncRuntime = new SyncRuntime(io);
  return runtime;
}
