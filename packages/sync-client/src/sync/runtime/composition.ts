import { SyncEngine } from "@synch/sync-engine";
import { SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import { SyncVersionHistoryService } from "../history/service";
import { reapplyAllowedRemoteVaultConfig } from "../local/config/reapply";
import { SyncEventRecorder } from "../local/events/recorder";
import { type ReconcileOnceResult, SyncLocalReconcileService } from "../local/reconcile/reconcile";
import type { SyncPullServiceDeps } from "../pull/pipeline";
import { SyncPullService } from "../pull/pipeline";
import { SyncPushService } from "../push/pipeline";
import { WriteRecovery } from "../recovery/journal";
import { SyncAuthorizedRequestClient } from "../remote/access/request-client";
import { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncBlobClient } from "../remote/transfer/blob-client";
import { TransferScheduler } from "../remote/transfer/transfer-scheduler";
import { SyncAutoLoop } from "../scheduler/loop";
import type { SyncStore } from "../store/ports";
import { SyncEventGate } from "../vault/event-gate";
import type { SyncRuntimeDeps } from "./contracts";
import { FileSelection } from "./file-selection";
import { ReconcilePolling } from "./lifecycle";
import { LocalWork } from "./local-work";
import { statusCallbacks } from "./status";

export function createSyncServices(deps: SyncRuntimeDeps, host: {
  getStore: () => SyncStore | null;
  requireStore: () => SyncStore;
  notifyLocalChange: () => void;
  reconcile: () => Promise<ReconcileOnceResult>;
  hasPolledSources: () => boolean;
}) {
  const transfers = new TransferScheduler();
  const eventGate = new SyncEventGate();
  const engine = deps.engine ?? new SyncEngine();
  const selection = new FileSelection(deps, engine);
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
    engine,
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
    getSyncToken: async () => await deps.getSyncToken(),
  };
  const notifyBlocked = () => deps.onBlockedSyncFilesChange?.();
  const requestClient = new SyncAuthorizedRequestClient({
    ...access,
    invalidateSyncToken: () => deps.invalidateSyncToken(),
    httpClient: deps.httpClient,
  });
  const blobs = new SyncBlobClient(requestClient, transfers);
  const pipeline = {
    ...shared,
    diagnostics: deps.diagnostics,
    getSyncToken: access.getSyncToken,
    blobClient: blobs,
    onConflict: (event: Parameters<SyncRuntimeDeps["notifySyncConflict"]>[0]) => deps.notifySyncConflict(event),
  };
  const push = new SyncPushService({
    ...pipeline,
    getDeviceFileRulesVersion: () => selection.version,
    fileReader: vaultAdapter,
    // Config switches can change while a batch is being verified. The push
    // guard runs both during preparation and immediately before commit.
    isDeviceFileExcluded: path => {
      const policy = selection.select(path);
      return policy.managedConfig ? !policy.included : !!host.getStore()?.deferredFiles && policy.excludedByDevice;
    },
    isExcludedAlias,
    deleteVerification: lookupFile ? {
      lookupFile,
      reconcile: host.reconcile,
    } : undefined,
    conflictFileWriter: vaultAdapter,
    onBlockedSyncFilesChange: notifyBlocked,
    ...fileSyncDiagnostics(deps.diagnostics, "upload"),
  });
  // Rebuild candidates from the persisted local deletion and live remote row
  // on every scan, including startup. Recheck dirty state after pulling changes.
  let canceledDeletes = new Map<string, string>();
  const pendingSettings = () => {
    return [...canceledDeletes].filter(([, path]) => selection.select(path).preferRemote)
      .map(([id]) => id);
  };
  const reconcile = new SyncLocalReconcileService({
    ...shared,
    isDeviceFileExcluded,
    shouldSyncPath: (path) => selection.includes(path),
    isExcludedAlias,
    onCanceledDeletes: files => { canceledDeletes = files; },
    diagnostics: deps.diagnostics,
    scanner: {
      lookupFile,
      areSameFilePaths,
      isExcludedPath: vaultAdapter.isExcludedPath?.bind(vaultAdapter),
      listFiles: async () => [...await vaultAdapter.listFiles(), ...await vaultConfigSource.listFiles()],
    },
  });
  const pullDeps: SyncPullServiceDeps = {
    ...pipeline,
    isDeviceFileExcluded: path => isDeviceFileExcluded(path) || isExcludedAlias(path),
    onLocalMutationQueued: host.notifyLocalChange,
    getDeviceFileRulesVersion: () => selection.version || undefined,
    assertFileRulesScanned: () => selection.assertScanned(),
    getConflictPolicy: deps.getConflictPolicy,
    onRemoteStatesChange: notifyBlocked,
    shouldApplyRemotePath: (path, deleted) =>
      selection.select(path, deleted).acceptRemote,
    shouldUseLatestRemoteVersion: (path) =>
      selection.select(path).preferRemote,
    eventGate,
    vaultAdapter,
    onRollbackDetected: (event) => deps.notifyRollbackDetected(event),
    ...fileSyncDiagnostics(deps.diagnostics, "download"),
  };
  const recovery = new WriteRecovery(pullDeps);
  const pull = new SyncPullService(pullDeps, recovery);
  const recover = async () => {
    const store = host.getStore();
    if (store) await recovery.recover(store);
  };
  const local = new LocalWork(activity, recover);
  const reapplyConfig = (ids?: readonly string[]) => local.run(() => reapplyAllowedRemoteVaultConfig({
    store: host.requireStore(),
    getRules: () => deps.getVaultConfigSyncRules(),
    configDir: deps.getConfigDir(),
    vaultWriter: vaultAdapter,
    eventGate,
    blobClient: blobs,
    getSyncToken: access.getSyncToken,
    getRemoteVaultKey: shared.getRemoteVaultKey,
    contentRuntime: content,
  }, ids));
  const loop = new SyncAutoLoop({
    engine,
    isDeferredEntry: async (id) => !!await host.getStore()?.deferredFiles?.get(id),
    hasNewlyIncludedFiles: async () => pendingSettings().length > 0 || await pull.hasNewlyIncludedFiles(),
    ...access,
    getSyncStore: host.getStore,
    realtimeClient: new SyncRealtimeClient({
      create: (url, protocols) =>
        deps.createWebSocket
          ? deps.createWebSocket(url, protocols)
          : new WebSocket(url, protocols),
    }),
    pushPendingMutations: async (session, shouldYield, options) =>
      await activity.run("push", async (report) => {
        await selection.ensureScanned(host.reconcile);
        selection.assertScanned();
        await recover();
        return await push.pushPendingMutations(session, report, shouldYield, options);
      }),
    unblockFileSizeBlockedMutations: async (session) =>
      await activity.run("local", async () => {
        const unblocked = await push.unblockFileSizeBlockedMutations(session.maxFileSizeBytes);
        if (unblocked > 0) notifyBlocked();
        return unblocked;
      }),
    pullOnce: async (session, mode) =>
      await activity.run("pull", async (report) => {
        if (mode !== "read-only") await selection.ensureScanned(host.reconcile);
        const result = await pull.pullOnce(session, report, mode);
        const ids = mode === "read-only" ? [] : pendingSettings();
        if (ids.length) {
          const candidates = canceledDeletes;
          await reapplyConfig(ids);
          for (const id of ids) candidates.delete(id);
        }
        return result;
      }),
    recoverEntryStates: async (session, entryIds) =>
      await activity.run("pull", async (report) => {
        await selection.ensureScanned(host.reconcile);
        await pull.recoverEntryStates(session, entryIds, report);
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
    runLocalMutationWork: async (work) => {
      await selection.ensureScanned(host.reconcile);
      loop.assertOpen();
      return await local.run(work);
    },
    pullOnce: async (session) => {
      await activity.run("pull", async (report) => {
        selection.assertScanned();
        await pull.pullOnce(session, report);
      });
    },
  });
  const polling = new ReconcilePolling({
    active: () => loop.isActive(),
    enabled: host.hasPolledSources,
    ready: () => deps.hasActiveRemoteVaultSession() && !!host.getStore(),
    reconcile: host.reconcile,
    notify: host.notifyLocalChange,
    onError: (error) => { void deps.onSyncError(error, "hidden_folder_scan"); },
  });

  return {
    activity, blobs, content, eventGate, history, local, loop, polling, reconcile, recorder, selection, vaultAdapter,
    async reapplyConfig() {
      try {
        return await reapplyConfig();
      } catch (error) {
        // The normal pull retry handles a failed download even at an unchanged cursor.
        if (pendingSettings().length) loop.requestPull();
        throw error;
      }
    },
    async dispose() {
      try {
        polling.stop();
        await loop.shutdown();
        await local.wait();
        await transfers.dispose();
        if (ownsContent) await content.dispose();
      } finally {
        engine.dispose();
      }
    },
  };
}
