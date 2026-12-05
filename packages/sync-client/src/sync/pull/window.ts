import type { SyncEngine } from "@synch/sync-engine";
import { downloadSizes } from "../content-storage/sizes";
import { WriteRecovery } from "../recovery/journal";
import type { SyncTokenResponse } from "../remote/access/client";
import {
  retrySyncStateWork,
  syncStateCoordinator,
  withSyncState,
  type SyncStateSnapshot,
} from "../state/concurrency/coordinator";
import { LocalFilesChangedError, SyncStateChangedError } from "../errors";
import { ApplyGroup } from "./application/apply";
import type {
  PullEntryStateApplierDeps,
  PullEntryStateApplyResult,
  PullEntryStateStore,
  PullEntryStateWindowApplyResult,
  PullWindowOptions,
} from "./contracts";
import { groupPullApplications, pullPlanFilePaths, type PreparedManifestApplication } from "./planning/groups";
import { PullManifestPlanner } from "./planning/planner";
import { PullBlobPreparer } from "./preparation/blobs";
import { prepareApplicationGroup } from "./preparation/group";
import { PullLocalFileSnapshots } from "./preparation/local-files";
import { PullPendingMutationHandler } from "./preparation/pending";
import { runPullPreparationPipeline } from "./preparation/pipeline";
import {
  DEFAULT_PREPARE_CONCURRENCY,
  pathsToRemoveForPlan,
  uniqueSyncPaths,
  type PlannedEntryState,
  type PullEntryStateManifestItem,
} from "./types";

export class PullEntryStateApplier {
  private readonly engine: SyncEngine;
  private readonly application: ApplyGroup;
  private readonly blobPreparer: PullBlobPreparer;
  private readonly manifestPlanner: PullManifestPlanner;
  private readonly pendingMutations: PullPendingMutationHandler;
  private readonly localFiles: PullLocalFileSnapshots;

  constructor(private readonly deps: PullEntryStateApplierDeps & { engine: SyncEngine }, private readonly writeRecovery: WriteRecovery) {
    this.engine = deps.engine;
    this.blobPreparer = new PullBlobPreparer(deps);
    this.manifestPlanner = new PullManifestPlanner(deps, this.engine);
    this.pendingMutations = new PullPendingMutationHandler(deps, this.engine);
    this.localFiles = new PullLocalFileSnapshots(deps);
    this.application = new ApplyGroup(deps, writeRecovery, this.localFiles, this.pendingMutations);
  }

  async applyManifestWindow(
    store: PullEntryStateStore,
    token: SyncTokenResponse,
    manifest: PullEntryStateManifestItem[],
    options: PullWindowOptions,
  ): Promise<PullEntryStateWindowApplyResult> {
    const totals = { entriesApplied: 0, filesWritten: 0, filesDeleted: 0, conflictsCreated: 0 };
    if (manifest.length === 0) return { ...totals, deferred: [], completedStates: [] };

    const completed = new Set<string>();
    const deferred = await retrySyncStateWork(async () => {
      if (options.mode !== "read-only") await this.writeRecovery.recover(store);
      const snapshot = syncStateCoordinator(store).watch();
      try {
        return await this.applyManifestWindowAttempt(store, token, manifest, options, snapshot, completed, totals);
      } finally {
        snapshot.dispose();
      }
    });
    return {
      ...totals,
      deferred,
      completedStates: manifest.filter((item) => completed.has(item.state.entryId)).map(({ state }) => ({
        entryId: state.entryId, revision: state.revision,
      })),
    };
  }

  private async applyManifestWindowAttempt(
    store: PullEntryStateStore,
    token: SyncTokenResponse,
    manifest: PullEntryStateManifestItem[],
    options: PullWindowOptions,
    snapshot: SyncStateSnapshot,
    completed: Set<string>,
    totals: PullEntryStateApplyResult,
  ): Promise<PullEntryStateManifestItem[]> {
    const { plans, deferred, superseded, skipped } = await this.manifestPlanner.planManifest(
      store, manifest, { deferExternalPathOwners: !options.finalWindow, appliedEntryIds: completed, selection: options.selection },
    );
    // A replica may have been edited since a partial pull committed this entry
    // but before it checkpointed the window. Reinstall even a replayed version.
    if (options.mode !== "read-only") await this.markAlreadyCurrentVaultWrites(store, plans);
    const withExistingPaths = async (items: PullEntryStateManifestItem[]) =>
      await Promise.all(items.map(async (item) => ({
        item, existingPath: (await store.getEntryById(item.state.entryId))?.path ?? null,
      })));
    const [supersededWithPaths, skippedWithPaths] = await Promise.all([
      withExistingPaths(superseded), withExistingPaths(skipped),
    ]);
    const groups: Array<{
      prepared: PreparedManifestApplication;
      estimate: number;
      pathsToSnapshot: string[];
    }> = [];
    for (const group of groupPullApplications(this.engine, plans, supersededWithPaths, skippedWithPaths)) {
      let estimate = 0;
      const supersededPathsToRemove = await this.findSupersededPathsToRemove(store, group.superseded, plans);
      const pathsToSnapshot = options.mode === "read-only" ? [] : uniqueSyncPaths([
        ...group.plans.flatMap(pullPlanFilePaths), ...supersededPathsToRemove,
      ]);
      for (const plan of group.plans) {
        const storedBytes = plan.state.blobSize;
        if (storedBytes != null && (!Number.isSafeInteger(storedBytes) || storedBytes < 0)) {
          throw new Error(`Entry state ${plan.state.entryId} has an invalid blob size.`);
        }
        if (!plan.state.deleted && !plan.skipVaultWrite && storedBytes != null) {
          estimate += downloadSizes(storedBytes).workingBytes;
        }
      }
      for (const path of pathsToSnapshot) {
        if (await this.deps.vaultAdapter.exists(path)) {
          estimate += (await this.deps.vaultAdapter.getFileSize(path)) * 8;
        }
      }
      groups.push({
        estimate,
        pathsToSnapshot,
        prepared: {
          ...group,
          supersededPathsToRemove,
          pathsToRemove: uniqueSyncPaths(group.plans.flatMap(pathsToRemoveForPlan)),
          pendingToClear: [],
          localMerges: new Map(),
          conflictCopies: [],
          writes: [],
        },
      });
    }
    let needsReplan = false;
    await runPullPreparationPipeline({
      groups,
      concurrency: this.deps.prepareConcurrency ?? DEFAULT_PREPARE_CONCURRENCY,
      runtime: this.deps.contentRuntime,
      estimatedBytes: (group) => group.estimate,
      prepare: async ({ prepared, pathsToSnapshot }, reservation) => {
        try {
          options.checkSelection?.();
          const localFiles = await this.localFiles.capture(pathsToSnapshot, reservation);
          if (await this.localFiles.recordUnobservedEdits(store, prepared.plans, localFiles, reservation)) return null;
          await prepareApplicationGroup(
            this.blobPreparer, this.pendingMutations, this.deps.vaultAdapter,
            store, token, prepared, reservation, options,
          );
          for (const conflict of prepared.conflictCopies) {
            const path = conflict.event.conflictPath;
            // Conflict copies were allocated only after checking nonexistence.
            if (path && !localFiles.has(path)) localFiles.set(path, null);
          }
          return localFiles;
        } catch (error) {
          if (error instanceof LocalFilesChangedError) throw error;
          for (const plan of prepared.plans) {
            this.deps.onFileSyncFailed?.({
              operation: plan.state.deleted ? "delete" : "upsert",
              path: plan.metadata.path ?? "<unavailable>", reason: "prepare_failed",
            });
          }
          throw error;
        }
      },
      apply: async ({ prepared }, localFiles, reservation) => {
        if (localFiles === null) {
          needsReplan = true;
          return;
        }
        try {
          await withSyncState(store, prepared.targets.lockResources(), async () => {
            const current = await this.localFiles.capture([...localFiles.keys()], reservation);
            const changedPaths = [...localFiles].filter(([path, hash]) => current.get(path) !== hash).map(([path]) => path);
            if (changedPaths.length > 0) throw new LocalFilesChangedError(changedPaths);
            const applied = await this.application.applyPreparedManifest(store, prepared, reservation, current, options.checkSelection);
            totals.filesDeleted += applied.filesDeleted;
            totals.entriesApplied += prepared.plans.length + prepared.superseded.length;
            totals.filesWritten += applied.filesWritten;
            totals.conflictsCreated += applied.mergeCopies + prepared.plans.filter((plan) => plan.pathConflict?.conflictPath).length
              + prepared.conflictCopies.filter((conflict) => conflict.event.conflictPath).length;
            for (const item of [...prepared.plans, ...prepared.superseded, ...prepared.skipped]) {
              completed.add(item.state.entryId);
            }
          }, snapshot);
        } catch (error) {
          if (error instanceof LocalFilesChangedError) {
            await this.localFiles.recordChanges(store, error.paths, reservation);
          }
          throw error;
        }
      },
      clear: ({ prepared }) => {
        prepared.writes.length = 0;
        prepared.localMerges.clear();
        prepared.conflictCopies.length = 0;
      },
    });
    // Gather edits from the entire window before spending a retry on replanning.
    if (needsReplan) throw new SyncStateChangedError();
    return deferred;
  }

  private async markAlreadyCurrentVaultWrites(
    store: PullEntryStateStore,
    plans: PlannedEntryState[],
  ): Promise<void> {
    for (const plan of plans) {
      // Only adopted files already at the target path can skip the vault write.
      // Path-collision plans still need their conflict copy materialized.
      if (
        (plan.adoptedLocalEntry?.hashMatches &&
          // Removing the old name before the write can unlink its adopted
          // destination when the filesystem treats the two paths as aliases.
          !pathsToRemoveForPlan(plan).some(Boolean) &&
          plan.adoptedLocalEntry.entry.path === plan.finalPath) ||
        (await this.isAlreadyAppliedToVault(store, plan))
      ) {
        plan.skipVaultWrite = true;
      }
    }
  }

  private async isAlreadyAppliedToVault(
    store: PullEntryStateStore,
    plan: PlannedEntryState,
  ): Promise<boolean> {
    if (
      plan.state.deleted ||
      !plan.finalPath ||
      plan.pathConflict ||
      plan.adoptedLocalEntry ||
      !plan.state.blobId ||
      !plan.hash
    ) {
      return false;
    }

    const pending = await store.getDirtyEntryMutation(plan.state.entryId);
    if (pending) {
      return false;
    }

    const remote = await store.getRemoteStateById(plan.state.entryId);
    if (
      !remote ||
      remote.deleted ||
      remote.revision !== plan.state.revision ||
      remote.path !== plan.finalPath ||
      remote.blobId !== plan.state.blobId ||
      remote.hash !== plan.hash
    ) {
      return false;
    }

    const local = await store.getLocalStateById(plan.state.entryId);
    return (
      !!local &&
      !local.deleted &&
      local.path === plan.finalPath &&
      local.blobId === plan.state.blobId &&
      local.hash === plan.hash
    );
  }

  private async findSupersededPathsToRemove(
    store: PullEntryStateStore,
    superseded: PullEntryStateManifestItem[],
    plans: PlannedEntryState[],
  ): Promise<string[]> {
    const claimedPaths = new Set(
      plans.map((plan) => plan.finalPath).filter((path): path is string => !!path),
    );
    const paths: Array<string | null> = [];
    for (const item of superseded) {
      const existing = await store.getEntryById(item.state.entryId);
      if (existing?.path && !existing.deleted && !claimedPaths.has(existing.path) &&
          !await this.deps.isDeviceFileExcluded?.(existing.path)) {
        paths.push(existing.path);
      }
    }
    return uniqueSyncPaths(paths);
  }
}
