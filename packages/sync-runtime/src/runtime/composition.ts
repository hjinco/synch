import { bindScan } from "./scan-io";
import { bindPull } from "./pull-io";
import { bindPush } from "./push-io";
import { configIO } from "./config-io";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { wasmPath } from "../rules/wasm-path";
import { foldVaultPath } from "../vault/path-aliases";
import { lazyOperations, wasmRuntime } from "../wasm/runtime";
import type { RuntimeIO } from "../wasm/operation-ports";
import { stateStore, syncStateCoordinator } from "../state/coordination";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import { SyncVersionHistoryService } from "../history/service";
import { SyncEventRecorder } from "./local-events";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { TransferScheduler } from "../remote/transfer/transfer-scheduler";
import { SyncAutoLoop } from "../scheduler/loop";
import type { SyncStore } from "../store/ports";
import { SyncEventGate } from "../vault/event-gate";
import type { SyncRuntimeDeps } from "./contracts";
import { ReconcilePolling } from "./lifecycle";
import { statusCallbacks } from "./status";

export function createSyncServices(deps: SyncRuntimeDeps, host: {
  getStore: () => SyncStore | null;
  requireStore: () => SyncStore;
  notifyLocalChange: () => void;
  hasPolledSources: () => boolean;
}) {
  const transfers = new TransferScheduler();
  const eventGate = new SyncEventGate();
  const ops = lazyOperations();
  const rules = () => JSON.stringify({
    fileRules: deps.getSyncFileRules(),
    vaultConfigRules: deps.getVaultConfigSyncRules(),
    configDir: deps.getConfigDir(),
  });
  const includes = (path: string) => ops().includes(wasmPath(path), rules());
  const activity = new SyncActivityReporter({
    setProgress: (progress) => deps.setSyncProgress(progress),
    getBaselineProgress: async () => await host.getStore()?.countSyncProgress() ?? { completedEntries: 0, totalEntries: 0 },
  });
  const ownsContent = !deps.contentRuntime;
  const content = deps.contentRuntime ?? new SyncContentRuntime({ maxBytesInFlight: deps.maxBytesInFlight, nativeFiles: deps.nativeFiles });
  const { vaultAdapter, vaultConfigSource } = deps;
  const lookupFile = vaultAdapter.lookupFile?.bind(vaultAdapter);
  const resolvePath = vaultAdapter.resolvePath?.bind(vaultAdapter) ??
    (lookupFile && (async (path: string) => (await lookupFile(path))?.path ?? path));
  const isExcludedAlias = (path: string) => {
    if (!resolvePath) return false;
    if (!ops().checkAlias(foldVaultPath(wasmPath(path)), rules(), foldVaultPath)) return false;
    return !includes(path) || resolvePath(path).then(stored => !includes(stored));
  };
  const areSameFilePaths = vaultAdapter.areSameFilePaths?.bind(vaultAdapter);
  const isDeviceFileExcluded = (path: string) => !!host.getStore()?.deferredFiles &&
    ops().excludedByDevice(wasmPath(path), rules());
  const shared = {
    getSyncStore: host.getStore,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    contentRuntime: content,
  };

  const recorder = new SyncEventRecorder({
    ...shared,
    areSameFilePaths,
    requireLocalStateForDelete: !!vaultAdapter.isExcludedPath,
    eventGate,
  });

  const access = {
    getApiBaseUrl: () => deps.getApiBaseUrl(),
    getSyncToken: () => deps.getSyncToken(),
  };
  const notifyBlocked = () => deps.onBlockedSyncFilesChange?.();
  const blobs = new SyncBlobClient(deps.authorizedRequests, transfers);
  const pipeline = {
    ...shared,
    diagnostics: deps.diagnostics,
    getSyncToken: access.getSyncToken,
    blobClient: blobs,
    onConflict: (event: Parameters<SyncRuntimeDeps["notifySyncConflict"]>[0]) => deps.notifySyncConflict(event),
  };
  const io: RuntimeIO = {
    rules, scan: () => reconcile(), recover: () => pull.recoverPendingWrites(),
    changed: () => new DeviceFileRulesChangedError(),
    requestPull: () => loop.requestPull(),
    restore: ids => local(() => {
      const store = host.requireStore();
      return ops().restoreConfig(syncStateCoordinator(store), stateStore(store), configIO(store, rules, {
        ...pipeline, eventGate, vaultWriter: vaultAdapter,
      }), ids);
    }),
  };

  const preferRemote = (path: string) => ops().preferRemote(wasmPath(path), rules());
  const pull = bindPull(ops, io, {
    ...pipeline,
    isDeviceFileExcluded: path => isDeviceFileExcluded(path) || isExcludedAlias(path),
    onLocalMutationQueued: host.notifyLocalChange,
    getDeviceFileRulesVersion: () => ops().version || undefined,
    getConflictPolicy: deps.getConflictPolicy,
    onRemoteStatesChange: notifyBlocked,
    shouldApplyRemotePath: (path, deleted) =>
      ops().acceptRemote(wasmPath(path), rules(), deleted),
    shouldUseLatestRemoteVersion: preferRemote,
    eventGate,
    vaultAdapter,
    onRollbackDetected: (event) => deps.notifyRollbackDetected(event),
    ...fileSyncDiagnostics(deps.diagnostics, "download"),
  });

  const local = <T>(work: () => Promise<T>, rename = false) =>
    wasmRuntime().runLocal(ops(), pull.recoverPendingWrites, () => activity.run("local", work), rename);
  const scan = bindScan(ops, {
    ...shared,
    isDeviceFileExcluded,
    shouldSyncPath: includes,
    isExcludedAlias,
    diagnostics: deps.diagnostics,
    scanner: {
      lookupFile,
      areSameFilePaths,
      isExcludedPath: vaultAdapter.isExcludedPath?.bind(vaultAdapter),
      listFiles: async () => [...await vaultAdapter.listFiles(), ...await vaultConfigSource.listFiles()],
    },
  });
  const reconcile = async () => {
    deps.onReconcileStatusChange?.(true);
    try {
      return await local(scan);
    } finally {
      deps.onReconcileStatusChange?.(false);
    }
  };

  const push = bindPush(ops, io, {
    ...pipeline,
    getDeviceFileRulesVersion: () => ops().version,
    fileReader: vaultAdapter,
    isDeviceFileExcluded: path => ops().excludesUpload(wasmPath(path), rules(), !!host.getStore()?.deferredFiles),
    isExcludedAlias,
    deleteVerification: lookupFile ? { lookupFile, reconcile } : undefined,
    conflictFileWriter: vaultAdapter,
    onBlockedSyncFilesChange: notifyBlocked,
    ...fileSyncDiagnostics(deps.diagnostics, "upload"),
  });
  const loop = new SyncAutoLoop({
    isDeferredEntry: async (id) => !!await host.getStore()?.deferredFiles?.get(id),
    hasNewlyIncludedFiles: async () => ops().hasPendingConfig(io) || await pull.hasNewlyIncludedFiles(),
    pushPendingMutations: (session, yieldWork, options) => activity.run("push", report =>
      push.pushPendingMutations(session, report, yieldWork, options)),
    pullOnce: (session, mode) => activity.run("pull", report =>
      pull.pullOnce(session, report, mode)),
    recoverEntryStates: (session, ids) => activity.run("pull", report =>
      pull.recoverEntryStates(session, ids, report)),
    unblockFileSizeBlockedMutations: session => activity.run("local", async () => {
      const count = await push.unblockFileSizeBlockedMutations(session.maxFileSizeBytes);
      if (count > 0) notifyBlocked();
      return count;
    }),
    ...access,
    getSyncStore: host.getStore,
    realtimeClient: new SyncRealtimeClient({
      create: (url, protocols) =>
        deps.createWebSocket
          ? deps.createWebSocket(url, protocols)
          : new WebSocket(url, protocols),
    }),
    shouldDeferSyncWork: () => deps.shouldDeferSyncWork(),
    ...statusCallbacks(deps, () => polling.stop()),
  });
  const pullForHistory = (session: SyncRealtimeSession) => activity.run("pull", async report => {
    await pull.pullOnce(session, report, "history");
  });
  const history = new SyncVersionHistoryService({
    getSyncToken: access.getSyncToken,
    getStore: host.requireStore,
    getRemoteVaultKey: shared.getRemoteVaultKey,
    blobClient: blobs,
    contentRuntime: content,
    withRealtimeSession: (work) => loop.withHistorySession(work),
    runLocalMutationWork: async work => {
      await ops().ensureScanned(io);
      loop.assertOpen();
      return local(work);
    },
    pullOnce: pullForHistory,
    async recoverUnconfirmedRestore(session) {
      if (loop.isActive()) return loop.requestPull();
      // An isolated history session closes as soon as the operation returns.
      await pullForHistory(session);
    },
  });
  const polling = new ReconcilePolling({
    active: () => loop.isActive(),
    enabled: host.hasPolledSources,
    ready: () => deps.hasActiveRemoteVaultSession() && !!host.getStore(),
    reconcile,
    notify: host.notifyLocalChange,
    onError: (error) => { void deps.onSyncError(error, "hidden_folder_scan"); },
  });

  return {
    activity, history, local, loop, polling, recorder, includes, ops,
    listBlocked: push.listBlockedSyncFiles,
    reconcile,
    reapplyConfig: () => ops().reapply(io),
    async dispose() {
      polling.stop();
      await loop.shutdown();
      await ops().wait();
      await transfers.dispose();
      if (ownsContent) await content.dispose();
    },
  };
}
