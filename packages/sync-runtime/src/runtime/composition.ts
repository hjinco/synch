import { SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import { bindPull } from "../host/downloads";
import type { EventSource } from "../host/local";
import { bindScan, eventIO } from "../host/local";
import type { RuntimeIO } from "../host/remote";
import { configIO } from "../host/remote";
import { bindPush } from "../host/uploads";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { TransferScheduler } from "../remote/transfer/transfer-scheduler";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { wasmPath } from "../rules/wasm-path";
import { historyIO, schedulerConnection } from "../scheduler/connection";
import type { SyncStore } from "../store/ports";
import { SyncEventGate } from "../vault/event-gate";
import { foldVaultPath } from "../vault/path-aliases";
import { lazyOperations } from "../wasm";
import type { SyncRuntimeDeps } from "./contracts";
import { statusCallbacks } from "./status";

export function createSyncServices(deps: SyncRuntimeDeps, getStore: () => SyncStore | null) {
  function requireStore() {
    const store = getStore();
    if (!store) throw new Error("Local sync store is not initialized.");
    return store;
  }
  function notifyLocalChange() {
    if (ops().disposed) return;
    deps.onLocalChangeQueued?.();
    ops().notifyLocal(scheduler.connection);
  }
  const hasPolledSources = () => deps.getSyncFileRules().includedHiddenFolders.length > 0 ||
    deps.getVaultConfigSyncRules().enabled;

  const transfers = new TransferScheduler();
  const eventGate = new SyncEventGate();
  const ops = lazyOperations();
  const rules = () => JSON.stringify({
    fileRules: deps.getSyncFileRules(),
    vaultConfigRules: deps.getVaultConfigSyncRules(),
    configDir: deps.getConfigDir(),
  });
  const includes = (path: string) => ops().includes(path, rules());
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
    return ops().aliasExclusion(path, rules(), foldVaultPath)
      ?? resolvePath(path).then(stored => !includes(stored));
  };
  const areSameFilePaths = vaultAdapter.areSameFilePaths?.bind(vaultAdapter);
  const isDeviceFileExcluded = (path: string) => !!getStore()?.deferredFiles &&
    ops().excludedByDevice(path, rules());
  const notifyBlocked = () => deps.onBlockedSyncFilesChange?.();
  const pipeline = {
    getSyncStore: getStore,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    getSyncToken: () => deps.getSyncToken(),
    contentRuntime: content,
    diagnostics: deps.diagnostics,
    blobClient: new SyncBlobClient(deps.authorizedRequests, transfers),
    onConflict: (event: Parameters<SyncRuntimeDeps["notifySyncConflict"]>[0]) => deps.notifySyncConflict(event),
    eventGate,
    areSameFilePaths,
    lookupFile,
  };
  const preferRemote = (path: string) => ops().preferRemote(path, rules());
  const pull = bindPull(ops, {
    ...pipeline,
    isDeviceFileExcluded: path => isDeviceFileExcluded(path) || isExcludedAlias(path),
    onLocalMutationQueued: notifyLocalChange,
    getDeviceFileRulesVersion: () => ops().version || undefined,
    getConflictPolicy: deps.getConflictPolicy,
    onRemoteStatesChange: notifyBlocked,
    shouldApplyRemotePath: (path, deleted) =>
      ops().acceptRemote(path, rules(), deleted),
    shouldUseLatestRemoteVersion: preferRemote,
    vaultAdapter,
    onRollbackDetected: (event) => deps.notifyRollbackDetected(event),
    ...fileSyncDiagnostics(deps.diagnostics, "download"),
  });

  const prepareScan = bindScan({
    ...pipeline,
    isDeviceFileExcluded,
    shouldSyncPath: includes,
    isExcludedAlias,
    scanner: {
      lookupFile,
      areSameFilePaths,
      isExcludedPath: vaultAdapter.isExcludedPath?.bind(vaultAdapter),
      listFiles: async () => [...await vaultAdapter.listFiles(), ...await vaultConfigSource.listFiles()],
    },
  });
  const io: RuntimeIO = {
    rules, prepareScan, journal: pull.journal,
    begin: kind => activity.begin(kind),
    scanning: active => deps.onReconcileStatusChange?.(active),
    changed: () => new DeviceFileRulesChangedError(),
    requestPull: () => { void ops().requestPull(scheduler.connection); },
    config: () => configIO(requireStore(), rules, { ...pipeline, vaultWriter: vaultAdapter }),
  };
  const events: EventSource = {
    path: wasmPath,
    localOnly: !!vaultAdapter.isExcludedPath,
    open: file => eventIO(pipeline, requireStore(), file),
    queued(change) {
      deps.diagnostics.record({ type: "local_file_queued", source: "event", ...change });
      notifyLocalChange();
    },
  };

  const push = bindPush(ops, {
    ...pipeline,
    getDeviceFileRulesVersion: () => ops().version,
    fileReader: vaultAdapter,
    isDeviceFileExcluded: path => ops().excludesUpload(path, rules(), !!getStore()?.deferredFiles),
    isExcludedAlias,
    conflictFileWriter: vaultAdapter,
    onBlockedSyncFilesChange: notifyBlocked,
    ...fileSyncDiagnostics(deps.diagnostics, "upload"),
  });
  const scheduler = schedulerConnection({
    isDeferredEntry: async (id) => !!await getStore()?.deferredFiles?.get(id),
    hasNewlyIncludedFiles: async () => ops().hasPendingConfig(io) || await pull.hasNewlyIncludedFiles(),
    pipeline: {
      host: io,
      preparePull: pull.preparePull,
      preparePush: push.preparePush,
    },
    unblockFileSizeBlockedMutations: session => activity.run("local", async () => {
      const count = await push.unblockFileSizeBlockedMutations(session.maxFileSizeBytes);
      if (count > 0) notifyBlocked();
      return count;
    }),
    getApiBaseUrl: () => deps.getApiBaseUrl(),
    getSyncToken: pipeline.getSyncToken,
    getSyncStore: getStore,
    realtimeClient: new SyncRealtimeClient({
      create: (url, protocols) =>
        deps.createWebSocket
          ? deps.createWebSocket(url, protocols)
          : new WebSocket(url, protocols),
    }),
    shouldDeferSyncWork: () => deps.shouldDeferSyncWork(),
    polling: {
      enabled: hasPolledSources,
      ready: () => deps.hasActiveRemoteVaultSession() && !!getStore(),
      notify: notifyLocalChange,
      onError: error => { void deps.onSyncError(error, "hidden_folder_scan"); },
    },
    ...statusCallbacks(deps),
  }, ops);
  const { connection } = scheduler;
  const history = historyIO({ ...pipeline, connection, getStore: requireStore });

  return {
    activity, history, scheduler, connection, includes, io, events,
    requireStore, notifyLocalChange, hasPolledSources,
    get ops() { return ops(); },
    listBlockedSyncFiles: push.listBlockedSyncFiles,
    dispose: () => ops().shutdown(connection, async () => {
      try {
        await transfers.dispose();
      } finally {
        if (ownsContent) await content.dispose();
      }
    }),
  };
}
