import { SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import { SyncVersionHistoryService } from "../history/service";
import { reapplyAllowedRemoteVaultConfig } from "../local/config/reapply";
import { SyncEventRecorder } from "../local/events/recorder";
import { SyncLocalReconcileService } from "../local/reconcile/reconcile";
import { SyncPullService } from "../pull/pipeline";
import { SyncPushService } from "./push-service";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { TransferScheduler } from "../remote/transfer/transfer-scheduler";
import { SyncAutoLoop } from "../scheduler/loop";
import type { SyncStore } from "../store/ports";
import { SyncEventGate } from "../vault/event-gate";
import { ConfigRestore } from "./config-restore";
import type { SyncRuntimeDeps } from "./contracts";
import { FileSelection } from "./file-selection";
import { ReconcilePolling } from "./lifecycle";
import { LocalWork } from "./local-work";
import { createReconcile, createSyncOperations } from "./operations";
import { statusCallbacks } from "./status";

export function createSyncServices(deps: SyncRuntimeDeps, host: {
  getStore: () => SyncStore | null;
  requireStore: () => SyncStore;
  notifyLocalChange: () => void;
  hasPolledSources: () => boolean;
}) {
  const transfers = new TransferScheduler();
  const eventGate = new SyncEventGate();
  const selection = new FileSelection(deps);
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
  const isExcludedAlias = (path: string) => selection.isExcludedAlias(path, resolvePath);
  const areSameFilePaths = vaultAdapter.areSameFilePaths?.bind(vaultAdapter);
  const isDeviceFileExcluded = (path: string) => !!host.getStore()?.deferredFiles &&
    selection.select(path).excludedByDevice;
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
  const preferRemote = (path: string) => selection.select(path).preferRemote;
  const pull = new SyncPullService({
    ...pipeline,
    isDeviceFileExcluded: path => isDeviceFileExcluded(path) || isExcludedAlias(path),
    onLocalMutationQueued: host.notifyLocalChange,
    getDeviceFileRulesVersion: () => selection.version || undefined,
    assertFileRulesScanned: () => selection.assertScanned(),
    getConflictPolicy: deps.getConflictPolicy,
    onRemoteStatesChange: notifyBlocked,
    shouldApplyRemotePath: (path, deleted) =>
      selection.select(path, deleted).acceptRemote,
    shouldUseLatestRemoteVersion: preferRemote,
    eventGate,
    vaultAdapter,
    onRollbackDetected: (event) => deps.notifyRollbackDetected(event),
    ...fileSyncDiagnostics(deps.diagnostics, "download"),
  });

  const local = new LocalWork(activity, () => pull.recoverPendingWrites());
  const config = new ConfigRestore(preferRemote, ids =>
    local.run(() => reapplyAllowedRemoteVaultConfig({
      store: host.requireStore(),
      getRules: () => deps.getVaultConfigSyncRules(),
      configDir: deps.getConfigDir(),
      vaultWriter: vaultAdapter,
      eventGate,
      blobClient: blobs,
      getSyncToken: access.getSyncToken,
      getRemoteVaultKey: shared.getRemoteVaultKey,
      contentRuntime: content,
    }, ids)));
  const scan = new SyncLocalReconcileService({
    ...shared,
    isDeviceFileExcluded,
    shouldSyncPath: (path) => selection.includes(path),
    isExcludedAlias,
    onCanceledDeletes: files => config.replace(files),
    diagnostics: deps.diagnostics,
    scanner: {
      lookupFile,
      areSameFilePaths,
      isExcludedPath: vaultAdapter.isExcludedPath?.bind(vaultAdapter),
      listFiles: async () => [...await vaultAdapter.listFiles(), ...await vaultConfigSource.listFiles()],
    },
  });
  const reconcile = createReconcile(local, selection, scan, active => deps.onReconcileStatusChange?.(active));

  const push = new SyncPushService({
    ...pipeline,
    getDeviceFileRulesVersion: () => selection.version,
    fileReader: vaultAdapter,
    isDeviceFileExcluded: path => selection.excludesUpload(path, !!host.getStore()?.deferredFiles),
    isExcludedAlias,
    deleteVerification: lookupFile ? { lookupFile, reconcile } : undefined,
    conflictFileWriter: vaultAdapter,
    onBlockedSyncFilesChange: notifyBlocked,
    ...fileSyncDiagnostics(deps.diagnostics, "upload"),
  });
  const operations = createSyncOperations({
    activity, selection, local, config, reconcile, pull, push, notifyBlocked,
  });

  const loop = new SyncAutoLoop({
    isDeferredEntry: async (id) => !!await host.getStore()?.deferredFiles?.get(id),
    ...operations.scheduler,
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
  const history = new SyncVersionHistoryService({
    getSyncToken: access.getSyncToken,
    getStore: host.requireStore,
    getRemoteVaultKey: shared.getRemoteVaultKey,
    blobClient: blobs,
    contentRuntime: content,
    withRealtimeSession: (work) => loop.withHistorySession(work),
    runLocalMutationWork: work => operations.runHistoryMutation(work, () => loop.assertOpen()),
    pullOnce: operations.pullForHistory,
    async recoverUnconfirmedRestore(session) {
      if (loop.isActive()) return loop.requestPull();
      // An isolated history session closes as soon as the operation returns.
      await operations.pullForHistory(session);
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
    activity, history, local, loop, polling, recorder, selection, push,
    reconcile,
    reapplyConfig: () => config.reapply(() => loop.requestPull()),
    async dispose() {
      polling.stop();
      await loop.shutdown();
      await local.wait();
      await transfers.dispose();
      if (ownsContent) await content.dispose();
    },
  };
}
