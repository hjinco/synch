import { hostTimers } from "@synch/sync-transport/platform";
import { createSyncEngine, type SyncEngine } from "./engine";
import type { SyncEngineDeps } from "./host/platform";
import type { ReconcileOnceResult } from "./host/local";
import type { SyncDiagnosticSource } from "./diagnostics/types";
import type { SyncStopScope } from "./types";
import type { SyncStore } from "./store";

export type SyncRuntimeDeps = Omit<SyncEngineDeps, "shouldDeferSyncWork" | "onLocalChangeQueued"> & {
  getSyncIntervalMs?: () => number;
  canSync?: () => boolean;
  onPendingChange?: () => void;
};

export type SyncPresence = Pick<SyncEngine,
  "setPresenceWatchEntryIds" | "setPresenceWatching" | "updatePresence" | "clearPresence"
>;
export type SyncHistory = Pick<SyncEngine,
  "listEntryVersionsForPath" | "previewEntryVersionForPath" | "restoreEntryVersionForPath" |
  "listDeletedEntries" | "restoreDeletedEntries" | "purgeDeletedEntries" | "previewDeletedEntry"
>;

export interface SyncResult {
  scan: ReconcileOnceResult;
  complete: boolean;
}

interface RealtimeSyncRequest {
  startAutoSync: boolean;
  forceSync: boolean;
  done: Promise<void>;
}

interface SyncSession {
  queued?: RealtimeSyncRequest;
  scanning?: RealtimeSyncRequest;
}

export class SyncRuntime {
  private readonly engine: SyncEngine;
  // Replacing the session invalidates queued work, even if a new vault starts immediately.
  private session: SyncSession = {};
  private rescan: Promise<void> = Promise.resolve();
  private queuedRescan?: SyncSession;
  private changingFileRules = false;
  private pendingFileRuleChange: symbol | null = null;
  private fileRuleSaves: Promise<void> = Promise.resolve();
  private fileRuleUpdates: Promise<void> = Promise.resolve();
  private cancelPeriodicTimer: (() => void) | null = null;
  private periodic: { session: SyncSession; done: Promise<void> } | null = null;
  private periodicSyncEnabled = false;

  constructor(private readonly deps: SyncRuntimeDeps) {
    this.engine = createSyncEngine({
      ...deps,
      shouldDeferSyncWork: () => this.changingFileRules || this.intervalMs > 0,
      onLocalChangeQueued: () => {
        if (this.intervalMs > 0 && !this.periodic) deps.onPendingChange?.();
      },
    });
  }

  private get intervalMs(): number {
    return this.deps.getSyncIntervalMs?.() ?? 0;
  }

  private canSync(): boolean {
    return this.deps.canSync?.() ?? this.deps.hasActiveRemoteVaultSession();
  }

  get presence(): SyncPresence { return this.engine; }
  get history(): SyncHistory { return this.engine; }

  hasStore() { return this.engine.hasStore(); }
  setStore(store: SyncStore) {
    this.endSession();
    this.engine.setStore(store);
  }

  detachStore() {
    this.endSession();
    return this.engine.detachStore();
  }

  closeStore() {
    this.endSession();
    return this.engine.closeStore();
  }

  async refreshDeviceState() {
    this.engine.invalidateDeviceFileRules();
    await this.engine.refreshSyncProgress();
  }

  readLocalVaultId() { return this.engine.readLocalVaultId(); }
  detachLocalVaultFromServer() { return this.engine.detachLocalVaultFromServer(); }
  registerVaultEvents() { this.engine.registerVaultEvents(); }
  setStorageStatusWatching(enabled: boolean) { this.engine.setStorageStatusWatching(enabled); }
  getEntryIdForPath(path: string) { return this.engine.getEntryIdForPath(path); }
  getPathForEntryId(id: string) { return this.engine.getPathForEntryId(id); }
  shouldSyncPath(path: string) { return this.engine.shouldSyncPath(path); }
  listBlockedSyncFiles() { return this.engine.listBlockedSyncFiles(); }

  async dispose({ drain = false } = {}): Promise<void> {
    this.stopAutoSync();
    try {
      if (drain) await this.drain();
      else await Promise.allSettled([this.periodic?.done, this.rescan]);
    } finally {
      try {
        await this.closeStore();
      } finally {
        await this.engine.dispose();
      }
    }
  }

  hasInFlightSync(): boolean {
    return this.periodic !== null || this.engine.hasInFlightSyncWork();
  }

  async drain(): Promise<void> {
    await Promise.all([this.engine.flushDebouncedPushAndWaitForInFlight(), this.periodic?.done, this.rescan]);
  }

  /** Run a complete cycle and release its connection before returning to a one-shot caller. */
  async syncOnce(onScan?: (scan: ReconcileOnceResult) => void): Promise<SyncResult> {
    const session = this.session;
    try {
      const scan = await this.reconcileForSync("manual");
      onScan?.(scan);
      const drained = await this.transfer(session, scan, { startAutoSync: true, forceSync: true });
      const complete = drained && !await this.engine.hasPendingMutations() && session === this.session;
      if (complete) this.recordSyncCompleted("manual");
      return { scan, complete };
    } finally {
      if (session === this.session) this.stopAutoSync();
    }
  }

  pullOnce(): Promise<void> {
    return this.engine.pullOnlyOnce();
  }

  /** A foreground watcher needs an initial pull even when the local scan is clean.
   * Propagate startup failures so the caller never announces a failed watch as ready.
   */
  async startWatching(): Promise<void> {
    const session = this.session;
    this.registerVaultEvents();
    const scan = await this.reconcileForSync("startup");
    if (await this.transfer(session, scan, { startAutoSync: true, forceSync: true })) {
      this.recordSyncCompleted("startup");
    }
  }

  async stopWatching(): Promise<void> {
    this.stopAutoSync();
    await this.rescan;
  }

  /** Share queued scans, but scan again for changes received after listing started. */
  requestReconcile(): Promise<void> {
    const session = this.session;
    if (this.queuedRescan === session) return this.rescan;
    this.queuedRescan = session;
    const run = async () => {
      if (session !== this.session) return;
      this.queuedRescan = undefined;
      try {
        await this.engine.reconcileOnce();
        // Removing a symlink can expose remote files without queuing a local mutation.
        if (session === this.session) this.engine.notifyLocalChange();
      } catch (error) {
        if (session === this.session) await this.deps.onSyncError(error, "reconcile");
      }
    };
    this.rescan = this.rescan.then(run, run);
    return this.rescan;
  }

  startAutoSync(): Promise<void> {
    return this.activate("startup");
  }

  resumeAutoSync(): Promise<void> {
    return this.activate("resume");
  }

  private async activate(reason: "startup" | "resume"): Promise<void> {
    const session = this.session;
    const resume = reason === "resume";
    const periodic = this.intervalMs > 0;
    const wasPeriodic = this.periodicSyncEnabled;
    if (!periodic) {
      this.stopPeriodicSync();
      await this.periodic?.done;
      if (session !== this.session) return;
      if (!resume) return this.requestRealtimeSync("startup", wasPeriodic);
    }

    try {
      this.engine.setStorageStatusWatching(true);
      if (periodic) {
        this.periodicSyncEnabled = true;
        if (resume && (this.cancelPeriodicTimer || this.periodic?.session === session)) return;
      }
      const started = await this.engine.startAutoSync();
      if (session !== this.session || !this.canSync()) return;
      if (resume && !started) {
        await this.engine.resumeAutoSyncConnection();
        if (session !== this.session || !this.canSync()) return;
      }
      if (periodic && this.periodicSyncEnabled) await this.runPeriodicSyncAndSchedule();
      else if (!periodic && wasPeriodic) await this.engine.syncNow();
    } catch (error) {
      if (session === this.session) {
        await this.deps.onSyncError(error, resume ? "auto_sync_resume" : "auto_sync_initialization");
      }
    }
  }

  async syncNow(): Promise<void> {
    const session = this.session;
    await this.fileRuleUpdates;
    if (session !== this.session || !this.canSync()) return;

    if (this.intervalMs > 0) {
      this.periodicSyncEnabled = true;
      await this.runPeriodicSyncAndSchedule();
      return;
    }

    await this.requestRealtimeSync("manual", true);
  }

  updateDeviceFileRules(save: (onChange: () => void) => Promise<boolean>): Promise<void> {
    const session = this.session;
    // A no-op queued behind a real change must still drain that change.
    const saved = this.fileRuleSaves.then(async () => {
      let changed = false;
      const syncEnabled = await save(() => {
        changed = true;
        this.pendingFileRuleChange = Symbol();
        this.changingFileRules = true;
        this.clearPeriodicSyncTimer();
        this.forgetRealtimeScans();
        this.engine.invalidateDeviceFileRules();
      });
      if (changed && !syncEnabled) this.pendingFileRuleChange = null;
    });
    const latestSave = saved.then(() => {}, () => {});
    this.fileRuleSaves = latestSave;
    const update = this.fileRuleUpdates.then(async () => {
      try {
        await saved;
        const change = this.pendingFileRuleChange;
        if (session !== this.session || this.fileRuleSaves !== latestSave || !change) return;
        if (!this.canSync() || !this.engine.hasStore()) return;
        await this.periodic?.done;
        if (session !== this.session) return;
        await this.engine.flushDebouncedPushAndWaitForInFlight();
        if (session !== this.session) return;
        await this.reconcileForSync("local_change");
        if (session !== this.session || this.pendingFileRuleChange !== change || !this.canSync()) return;
        this.pendingFileRuleChange = null;
        this.engine.refreshHiddenFolderReconcileTimer();
        this.changingFileRules = false;
        if (await this.engine.syncNow() && session === this.session) this.recordSyncCompleted("local_change");
      } catch (error) {
        if (session === this.session && this.fileRuleSaves === latestSave) await this.deps.onSyncError(error, "file_rule_update");
      } finally {
        if (this.fileRuleSaves === latestSave) {
          this.pendingFileRuleChange = null;
          this.changingFileRules = false;
          this.scheduleNextPeriodicSync();
        }
      }
    });
    this.fileRuleUpdates = update.catch(() => {});
    return update;
  }

  async reconcileAfterFileRuleChange(): Promise<void> {
    const session = this.session;
    this.forgetRealtimeScans();
    if (!this.deps.hasActiveRemoteVaultSession() || !this.engine.hasStore()) {
      return;
    }

    try {
      this.deps.setSyncStatus("syncing");
      this.engine.refreshHiddenFolderReconcileTimer();
      await this.engine.reapplyAllowedRemoteVaultConfig();
      if (session !== this.session || !this.canSync()) return;
      if (this.intervalMs > 0) {
        this.periodicSyncEnabled = true;
        await this.runPeriodicSyncAndSchedule();
        return;
      }
      this.recordSyncStarted("local_change");
      const reconcile = await this.engine.reconcileOnce();
      this.recordSyncReconciled("local_change", reconcile);
      if (session !== this.session || !this.canSync()) return;
      if (await this.engine.syncNow() && session === this.session) {
        this.recordSyncCompleted("local_change");
      }
    } catch (error) {
      if (session === this.session) await this.deps.onSyncError(error, "file_rule_update");
    }
  }

  private recordSyncStarted(source: SyncDiagnosticSource): void {
    this.deps.diagnostics.record({
      type: "sync_started",
      source,
    });
  }

  private recordSyncReconciled(
    source: SyncDiagnosticSource,
    result: ReconcileOnceResult,
  ): void {
    this.deps.diagnostics.record({
      type: "sync_reconciled",
      source,
      filesScanned: result.filesScanned,
      filesQueuedForUpsert: result.filesQueuedForUpsert,
      filesQueuedForDelete: result.filesQueuedForDelete,
    });
  }

  private recordSyncCompleted(source: SyncDiagnosticSource): void {
    this.deps.diagnostics.record({
      type: "sync_completed",
      source,
    });
  }

  private async runPeriodicSyncAndSchedule(): Promise<void> {
    const session = this.session;
    this.clearPeriodicSyncTimer();
    if (this.periodic) {
      if (this.periodic.session === session) return this.periodic.done;
      await this.periodic.done;
      if (session === this.session && this.periodicSyncEnabled) return this.runPeriodicSyncAndSchedule();
      return;
    }

    const done = this.runPeriodicSyncCycle(session);
    this.periodic = { session, done };
    try {
      await done;
    } finally {
      this.periodic = null;
      if (session === this.session) this.scheduleNextPeriodicSync();
    }
  }

  private requestRealtimeSync(source: "startup" | "manual", forceSync: boolean): Promise<void> {
    const scope = this.session;
    // A scan already in progress may have passed a hidden folder or config file.
    // Those sources have no vault events to fill the gap for a later manual request.
    const shared = scope.scanning && (source === "startup" || !this.engine.hasPolledReconcileSources())
      ? scope.scanning
      : scope.queued;
    if (shared) {
      shared.startAutoSync ||= source === "startup";
      shared.forceSync ||= forceSync;
      return shared.done;
    }

    const previous = scope.scanning?.done ?? Promise.resolve();
    const run = () => this.runRealtimeSync(scope, request, source);
    const request: RealtimeSyncRequest = {
      startAutoSync: source === "startup",
      forceSync,
      done: previous.then(run, run),
    };
    scope.queued = request;
    return request.done;
  }

  private forgetRealtimeScans(): void {
    this.session.scanning = undefined;
    this.session.queued = undefined;
  }

  private async runRealtimeSync(
    scope: SyncSession,
    request: RealtimeSyncRequest,
    source: "startup" | "manual",
  ): Promise<void> {
    try {
      if (scope !== this.session) return;
      if (scope.queued === request) {
        scope.queued = undefined;
        scope.scanning = request;
      }
      const reconcile = await this.reconcileForSync(source);
      if (scope !== this.session || !this.canSync()) return;

      // A manual request received during the network phase needs a fresh scan.
      if (scope.scanning === request) scope.scanning = undefined;
      if (request.startAutoSync) this.engine.setStorageStatusWatching(true);
      if (await this.transfer(scope, reconcile, request)) this.recordSyncCompleted(source);
    } catch (error) {
      if (scope !== this.session) return;
      if (request.startAutoSync) {
        this.engine.setStorageStatusWatching(false);
        this.engine.setPresenceWatching(false);
        this.deps.setStorageStatus(null);
      }
      await this.deps.onSyncError(error, request.startAutoSync ? "auto_sync_initialization" : "auto_sync");
    } finally {
      if (scope.scanning === request) scope.scanning = undefined;
    }
  }

  private async transfer(
    session: SyncSession,
    scan: ReconcileOnceResult,
    request: Pick<RealtimeSyncRequest, "startAutoSync" | "forceSync">,
  ): Promise<boolean> {
    const current = () => session === this.session && this.canSync();
    if (!current()) return false;
    if (request.startAutoSync) await this.engine.startAutoSync();
    if (!current()) return false;
    const needed = request.forceSync || scan.filesQueuedForUpsert > 0 ||
      scan.filesQueuedForDelete > 0 || await this.engine.hasPendingMutations();
    if (!current()) return false;
    if (needed && !await this.engine.syncNow()) return false;
    return current();
  }

  private async reconcileForSync(
    source: "startup" | "manual" | "periodic" | "local_change",
  ): Promise<ReconcileOnceResult> {
    this.recordSyncStarted(source);
    if (source !== "startup") this.deps.setSyncStatus("syncing");
    const reconcile = await this.engine.reconcileOnce();
    this.recordSyncReconciled(source, reconcile);
    await this.engine.waitForLocalMutationWork();
    return reconcile;
  }

  private async runPeriodicSyncCycle(session: SyncSession): Promise<void> {
    try {
      await this.reconcileForSync("periodic");
      if (session !== this.session || !this.canSync()) return;
      if (await this.engine.syncNow() && session === this.session) this.recordSyncCompleted("periodic");
    } catch (error) {
      if (session !== this.session || !this.periodicSyncEnabled) {
        return;
      }
      await this.deps.onSyncError(error, "auto_sync");
    }
  }

  private scheduleNextPeriodicSync(): void {
    const intervalMs = this.intervalMs;
    if (this.changingFileRules || !this.periodicSyncEnabled || intervalMs <= 0 || this.cancelPeriodicTimer) {
      return;
    }

    const clock = hostTimers();
    const timer = clock.setTimeout(() => {
      this.cancelPeriodicTimer = null;
      void this.runPeriodicSyncAndSchedule();
    }, intervalMs);
    this.cancelPeriodicTimer = () => clock.clearTimeout(timer);
  }

  stopAutoSync(scope: SyncStopScope = "all-sessions"): void {
    this.endSession();
    this.engine.setStorageStatusWatching(false);
    this.engine.setPresenceWatching(false);
    this.engine.stopAutoSync(scope);
    this.deps.setStorageStatus(null);
  }

  private endSession(): void {
    this.session = {};
    this.queuedRescan = undefined;
    this.stopPeriodicSync();
  }

  private stopPeriodicSync(): void {
    this.periodicSyncEnabled = false;
    this.clearPeriodicSyncTimer();
  }

  private clearPeriodicSyncTimer(): void {
    this.cancelPeriodicTimer?.();
    this.cancelPeriodicTimer = null;
  }
}
