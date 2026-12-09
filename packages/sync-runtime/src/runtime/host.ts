import type { SyncRuntime as WasmSyncRuntime } from "../bindings.js";
import { SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import { bindPull } from "../host/downloads";
import { bindScan, eventIO, type EventSource } from "../host/local";
import { configIO } from "../host/remote";
import { bindPush } from "../host/uploads";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { TransferScheduler } from "../remote/transfer/transfer-scheduler";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { wasmPath } from "../rules/wasm-path";
import { historyIO, socketIO, type HistoryIO } from "../scheduler/connection";
import { SyncEventGate } from "../vault/event-gate";
import { foldVaultPath } from "../vault/path-aliases";
import { stateStore } from "../state/coordination";
import { wasmRuntime } from "../wasm";
import type { SyncRuntimeDeps } from "../host/platform";
import type { OpenPull, SelectionIO } from "../host/downloads";
import type { PushWork } from "../host/uploads";
import type { SyncRealtimeSession } from "../realtime-contracts";
import type { SyncOperationProgress } from "../diagnostics/types";

type Report = (progress: SyncOperationProgress) => Promise<void>;

// Per-instance JS resources. Application callbacks stay on the original platform.
export interface SessionIO extends ReturnType<typeof socketIO> {
  rules(): string;
  begin(kind: "pull" | "push" | "local"): ReturnType<SyncActivityReporter["begin"]>;
  scanning(active: boolean): void;
  prepareScan(): import("../host/local").ScanWork;
  journal(): import("../host/journal").Journal | undefined;
  changed(): Error;
  config(): ReturnType<typeof configIO>;
  selection(): SelectionIO | undefined;
  preparePull(session: SyncRealtimeSession, report: Report): OpenPull;
  preparePush(session: SyncRealtimeSession, report: Report): PushWork;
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

  const transfers = new TransferScheduler();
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
    getSyncStore: getStore,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    vaultAdapter,
    isExcludedAlias,
    getSyncToken: () => deps.getSyncToken(),
    contentRuntime: content,
    diagnostics: deps.diagnostics,
    blobClient: new SyncBlobClient(deps.authorizedRequests, transfers),
    onConflict: (event: Parameters<SyncRuntimeDeps["notifySyncConflict"]>[0]) => deps.notifySyncConflict(event),
    eventGate,
    areSameFilePaths,
    lookupFile,
  };
  const pull = bindPull({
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

  const prepareScan = bindScan({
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

  const preparePush = bindPush({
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
  const io: SessionIO = {
    ...socketIO(deps, () => runtime, client),
    ...pull,
    rules,
    prepareScan,
    preparePush,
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
        await transfers.dispose();
      } finally {
        if (ownsContent) await content.dispose();
      }
    },
  };
  const { SyncRuntime } = wasmRuntime();
  const runtime: WasmSyncRuntime = new SyncRuntime(deps, io);
  return runtime;
}
