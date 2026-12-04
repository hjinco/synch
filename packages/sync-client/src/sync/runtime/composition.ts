import { SyncContentRuntime } from "../content/content-runtime";
import { fileSyncDiagnostics } from "../diagnostics/file-transfer";
import { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import { SyncVersionHistoryService } from "../history/service";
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
import {
  isExcludedByDeviceFileRules,
  shouldApplyRemoteVaultPath,
  shouldUseLatestRemoteVaultConfig,
} from "../rules/vault-path-policy";
import { SyncAutoLoop } from "../scheduler/loop";
import type { SyncStore } from "../store/ports";
import { SyncEventGate } from "../vault/event-gate";
import type { SyncVaultFile } from "../vault/ports";
import type { SyncEngineDeps } from "./contracts";
import { FileSelection } from "./file-selection";
import { ReconcilePolling } from "./lifecycle";
import { LocalWork } from "./local-work";
import { statusCallbacks } from "./status";

export function createRuntime(deps: SyncEngineDeps, host: {
  getStore: () => SyncStore | null;
  requireStore: () => SyncStore;
  notifyLocalChange: () => void;
  reconcile: () => Promise<ReconcileOnceResult>;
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
  const content = deps.contentRuntime ?? new SyncContentRuntime({ maxBytesInFlight: deps.maxBytesInFlight });
  const vaultAdapter = deps.vaultAdapter;
  const vaultConfigSource = deps.vaultConfigSource;
  const isDeviceFileExcluded = (path: string) => !!host.getStore()?.deferredFiles &&
    isExcludedByDeviceFileRules(path, selection.rules());
  const shared = {
    getSyncStore: host.getStore,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    contentRuntime: content,
  };
  const recorder = new SyncEventRecorder({
    ...shared,
    areSameFilePaths: vaultAdapter.areSameFilePaths?.bind(vaultAdapter),
    requireLocalStateForDelete: !!vaultAdapter.isExcludedPath,
    eventGate,
  });

  const requestClient = new SyncAuthorizedRequestClient({
    getApiBaseUrl: () => deps.getApiBaseUrl(),
    getSyncToken: async () => await deps.getSyncToken(),
    invalidateSyncToken: () => deps.invalidateSyncToken(),
    httpClient: deps.httpClient,
  });
  const blobs = new SyncBlobClient(requestClient, transfers);
  const push = new SyncPushService({
    ...shared,
    isDeviceFileExcluded,
    getDeviceFileRulesVersion: () => selection.version,
    diagnostics: deps.diagnostics,
    getSyncToken: async () => await deps.getSyncToken(),
    fileReader: vaultAdapter,
    conflictFileWriter: vaultAdapter,
    blobClient: blobs,
    onConflict: (event) => deps.notifySyncConflict(event),
    onBlockedSyncFilesChange: () => deps.onBlockedSyncFilesChange?.(),
    ...fileSyncDiagnostics(deps.diagnostics, "upload"),
  });
  const reconcile = new SyncLocalReconcileService({
    ...shared,
    isDeviceFileExcluded,
    shouldSyncPath: (path) => selection.includes(path),
    scanner: {
      areSameFilePaths: vaultAdapter.areSameFilePaths?.bind(vaultAdapter),
      isExcludedPath: vaultAdapter.isExcludedPath?.bind(vaultAdapter),
      listFiles: async () => {
        const byPath = new Map<string, SyncVaultFile>();
        for (const file of await vaultAdapter.listFiles()) {
          byPath.set(file.path, file);
        }
        for (const file of await vaultConfigSource.listFiles()) {
          byPath.set(file.path, file);
        }
        return [...byPath.values()];
      },
    },
  });
  const pullDeps: SyncPullServiceDeps = {
    ...shared,
    onLocalMutationQueued: () => host.notifyLocalChange(),
    getDeviceFileRulesVersion: () => selection.version || undefined,
    assertFileRulesScanned: () => selection.assertScanned(),
    isDeviceFileExcluded,
    diagnostics: deps.diagnostics,
    getConflictPolicy: deps.getConflictPolicy,
    onRemoteStatesChange: () => deps.onBlockedSyncFilesChange?.(),
    getSyncToken: async () => await deps.getSyncToken(),
    shouldApplyRemotePath: (path, deleted) =>
      shouldApplyRemoteVaultPath(path, selection.rules(), { deleted }),
    shouldUseLatestRemoteVersion: (path) =>
      shouldUseLatestRemoteVaultConfig(path, selection.rules()),
    eventGate,
    vaultAdapter,
    blobClient: blobs,
    onConflict: (event) => deps.notifySyncConflict(event),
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
  const loop = new SyncAutoLoop({
    isDeferredEntry: async (id) => !!await host.getStore()?.deferredFiles?.get(id),
    hasNewlyIncludedFiles: () => pull.hasNewlyIncludedFiles(),
    getApiBaseUrl: () => deps.getApiBaseUrl(),
    getSyncToken: async () => await deps.getSyncToken(),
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
        const unblocked = await push.unblockFileSizeBlockedMutations(
          session.maxFileSizeBytes,
        );
        if (unblocked > 0) {
          deps.onBlockedSyncFilesChange?.();
        }
        return unblocked;
      }),
    pullOnce: async (session, mode) =>
      await activity.run("pull", async (report) => {
        if (mode !== "read-only") await selection.ensureScanned(host.reconcile);
        return await pull.pullOnce(session, report, mode);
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
    getSyncToken: async () => await deps.getSyncToken(),
    getStore: host.requireStore,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    blobClient: blobs,
    contentRuntime: content,
    withRealtimeSession: (work) => loop.withHistorySession(work),
    runLocalMutationWork: async (work) => {
      await selection.ensureScanned(host.reconcile);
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
    async dispose() {
      await transfers.dispose();
      if (ownsContent) await content.dispose();
    },
  };
}
