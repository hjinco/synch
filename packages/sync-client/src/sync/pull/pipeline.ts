import { SyncEngine } from "@synch/sync-engine";
import type { EntryStatePageCursor } from "../remote/changes";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import { SyncWorkProgress } from "../diagnostics/work-progress";
import { WriteRecovery } from "../recovery/journal";
import type { SyncTokenResponse } from "../remote/access/client";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { captureDeviceFileRulesVersion } from "../rules/device-file-rules-version";
import type { SyncCursorStore, SyncRemoteEntryStore, SyncStore } from "../store/ports";
import type {
  PullEntryStateApplierDeps,
  PullEntryStateApplyResult,
  PullEntryStateManifestItem,
  PullEntryStateStore,
  PullEntryStateVaultAdapter,
} from "./contracts";
import { createManifestItems } from "./manifest/decode";
import { loadRecoveryManifest } from "./manifest/recovery";
import { DeviceFileSelection } from "./selection/device-file-selection";
import type { PullMode } from "./types";
import { PullEntryStateApplier } from "./window";

const DEFAULT_PULL_BATCH = 100;
const DEFAULT_PULL_APPLY_WINDOW = 100;

export interface SyncPullServiceDeps extends PullEntryStateApplierDeps {
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPullStore | null;
  getDeviceFileRulesVersion?: () => number | undefined;
  assertFileRulesScanned?: () => void;
  applyWindowSize?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onRemoteStatesChange?: () => void;
}

export interface SyncPullStore extends SyncCursorStore, PullEntryStateStore, Pick<SyncStore, "deferredFiles">,
  Pick<SyncRemoteEntryStore, "listRemoteStates"> {}

export interface PullOnceResult extends PullEntryStateApplyResult {
  cursor: number;
}

export class SyncPullService {
  private readonly engine: SyncEngine;
  private checkedSelection?: { store: SyncPullStore; version: number };
  private readonly entryStateApplier: PullEntryStateApplier;

  constructor(
    private readonly deps: SyncPullServiceDeps,
    private readonly writeRecovery = new WriteRecovery(deps),
  ) {
    this.engine = deps.engine ?? new SyncEngine();
    this.entryStateApplier = new PullEntryStateApplier({ ...deps, engine: this.engine }, writeRecovery);
  }

  async recoverPendingWrites(): Promise<void> {
    const store = this.deps.getSyncStore();
    if (store) await this.writeRecovery.recover(store);
  }

  /** Reconcile stale entries without rewinding or advancing the global cursor. */
  async recoverEntryStates(
    session: Pick<SyncRealtimeSession, "listEntryStates">,
    entryIds: string[],
    onProgress = this.deps.onProgress ?? (async (_progress: SyncOperationProgress) => {}),
  ): Promise<void> {
    if (entryIds.length === 0) return;
    const store = this.deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const { assertCurrent: checkSelection } = this.captureFileRules();
    await this.writeRecovery.recover(store);
    const token = await this.deps.getSyncToken();
    const progress = new SyncWorkProgress("pull");
    await onProgress(progress.snapshot());
    const selection = await this.loadFileSelection(store, false);
    const manifest = await this.loadRecovery(session, store, entryIds, async (items) => {
      progress.register(items.map(manifestKey));
      await onProgress(progress.snapshot());
    });
    progress.seal();
    await onProgress(progress.snapshot());
    try {
      // Resolve ownership across the whole recovery snapshot, including owners
      // fetched in later batches. Blob preparation remains byte-budgeted.
      checkSelection();
      const applied = await selection.applyWindow(manifest, (items) =>
        this.entryStateApplier.applyManifestWindow(store, token, items, { finalWindow: true, selection, checkSelection }));
      progress.complete(applied.completedStates.map(stateKey));
      progress.complete(manifest.filter((item) => item.contextOnly).map(manifestKey));
      await onProgress(progress.snapshot());
    } finally {
      if (selection.hasStorageExclusions) this.checkedSelection = undefined;
      if (manifest.length > 0) this.deps.onRemoteStatesChange?.();
    }
  }

  async pullOnce(
    session: Pick<SyncRealtimeSession, "listEntryStates">,
    onProgress = this.deps.onProgress ?? (async (_progress: SyncOperationProgress) => {}),
    mode: PullMode = "bidirectional",
  ): Promise<PullOnceResult> {
    const store = this.deps.getSyncStore();
    if (!store) {
      throw new Error("Sync store is not initialized.");
    }

    const { version, assertCurrent: checkSelection } = this.captureFileRules(mode);
    if (mode !== "read-only") await this.writeRecovery.recover(store);
    const token = await this.deps.getSyncToken();
    let cursor = await store.getCursor();
    // Excluded paths keep remote metadata without claiming it was applied.
    // When a path becomes available, replay a fresh authenticated snapshot;
    // never reset the persisted checkpoint or apply stale cached remote data.
    const selection = await this.loadFileSelection(store, !this.alreadyChecked(store, version));
    const recovering = selection.newlyIncluded.size > 0;
    const requestCursor = await this.needsExcludedPathReplay(store) ? 0 : cursor;
    let hasMore = true;
    let targetCursor: number | null = null;
    const progress = new SyncWorkProgress("pull");
    const received = new Set<string>();
    await onProgress(progress.snapshot());
    let window: PullEntryStateManifestItem[] = [];
    const applyWindowSize = normalizePositiveInteger(
      this.deps.applyWindowSize,
      DEFAULT_PULL_APPLY_WINDOW,
    );
    const totals = {
      entriesApplied: 0,
      filesWritten: 0,
      filesDeleted: 0,
      conflictsCreated: 0,
    };

    const preparePage = async (
      target: number | null,
      after: EntryStatePageCursor | null,
    ) => {
      const page = await session.listEntryStates({
        sinceCursor: requestCursor,
        targetCursor: target,
        after,
        limit: DEFAULT_PULL_BATCH,
      });
      const entries = page.entries.filter((entry) => {
        const key = stateKey(entry);
        if (received.has(key)) return false;
        received.add(key);
        return true;
      });
      const items = await createManifestItems(this.deps, entries);
      return { page, items };
    };
    // Observe errors immediately, but propagate them only when consuming the page.
    const startPage = (
      target: number | null,
      after: EntryStatePageCursor | null,
    ) => preparePage(target, after).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    let pendingPage = startPage(null, null);
    let remoteStatesMayHaveChanged = false;

    try {
      while (hasMore) {
        const result = await pendingPage;
        if (!result.ok) throw result.error;
        const { page, items } = result.value;
        checkSelection();
        if (recovering && targetCursor !== null && targetCursor !== page.targetCursor) {
          throw new Error("Entry-state pagination changed its target cursor.");
        }
        targetCursor = page.targetCursor;
        hasMore = page.hasMore;
        // Only metadata is prefetched. Planning, vault writes and checkpoints stay
        // ordered, and at most one page is prepared ahead of the current window.
        if (hasMore) pendingPage = startPage(targetCursor, page.nextAfter);
        progress.register(items.map(manifestKey));
        window.push(...items);
        if (recovering && !hasMore) {
          window = await this.includeDeferredFiles(session, store, window, selection.newlyIncluded, targetCursor, progress);
        }
        if (!hasMore) progress.seal();
        await onProgress(progress.snapshot());

        if (window.length && ((!recovering && window.length >= applyWindowSize) || !hasMore)) {
          checkSelection();
          const appliedWindow = window;
          remoteStatesMayHaveChanged = true;
          const applied = await selection.applyWindow(window, (items) =>
            this.entryStateApplier.applyManifestWindow(store, token, items, {
              finalWindow: !hasMore, selection, checkSelection, mode,
            }));
          totals.entriesApplied += applied.entriesApplied;
          totals.filesWritten += applied.filesWritten;
          totals.filesDeleted += applied.filesDeleted;
          totals.conflictsCreated += applied.conflictsCreated;
          window = applied.deferred;
          cursor = await this.checkpointAppliedWindow(
            store,
            cursor,
            appliedWindow,
            applied.deferred,
            hasMore ? null : targetCursor,
          );
          progress.complete(applied.completedStates.map(stateKey));
          progress.complete(appliedWindow.filter((item) => item.contextOnly).map(manifestKey));
          await onProgress(progress.snapshot());
        }
      }
    } finally {
      // Do not let background work outlive pullOnce (or its crypto/session).
      await pendingPage;
      // Refresh host warnings once per pull, including skipped remote files and
      // partial progress before a later failure. Empty polls need no refresh.
      if (selection.hasStorageExclusions) this.checkedSelection = undefined;
      if (remoteStatesMayHaveChanged) this.deps.onRemoteStatesChange?.();
    }

    checkSelection();
    this.rememberSelection(store, version, selection);

    // An empty final page can still advance the target. A deferred suffix
    // must survive even if a future planner returns it on the last page.
    if (targetCursor !== null && targetCursor > cursor) {
      cursor = await this.checkpointAppliedWindow(store, await store.getCursor(), [], window, targetCursor);
    }

    return { cursor, ...totals };
  }

  /** An old tombstone or move can release a path claimed in the new delta. */
  private async includeDeferredFiles(
    session: Pick<SyncRealtimeSession, "listEntryStates">,
    store: SyncPullStore,
    delta: PullEntryStateManifestItem[],
    newlyIncluded: ReadonlySet<string>,
    targetCursor: number,
    progress: SyncWorkProgress,
  ): Promise<PullEntryStateManifestItem[]> {
    const byId = new Map(delta.map((item) => [item.state.entryId, item]));
    const missing = [...newlyIncluded].filter((id) => !byId.has(id));
    if (!missing.length) return delta;
    const recovered = await this.loadRecovery(session, store, missing, async (items) => {
      progress.register(items.map(manifestKey));
    }, targetCursor);
    for (const item of recovered) {
      if (!byId.has(item.state.entryId)) byId.set(item.state.entryId, item);
    }
    if (missing.some((id) => !byId.has(id))) {
      throw new Error("A deferred file changed during recovery. Retry with a fresh snapshot.");
    }
    return [...byId.values()].sort((a, b) => a.state.updatedSeq - b.state.updatedSeq);
  }

  private loadRecovery(
    session: Pick<SyncRealtimeSession, "listEntryStates">,
    store: SyncPullStore,
    ids: string[],
    onItems: (items: PullEntryStateManifestItem[]) => Promise<void>,
    targetCursor?: number,
  ) {
    return loadRecoveryManifest(session, store, ids, {
      decode: (entries) => createManifestItems(this.deps, entries), targetCursor, onItems,
      shouldApplyRemotePath: async (path, deleted) => !await this.deps.isDeviceFileExcluded?.(path) &&
        this.deps.shouldApplyRemotePath?.(path, deleted) !== false,
    });
  }

  private async checkpointAppliedWindow(
    store: SyncPullStore,
    currentCursor: number,
    window: PullEntryStateManifestItem[],
    deferred: PullEntryStateManifestItem[],
    finalTargetCursor: number | null,
  ): Promise<number> {
    const { cursor: safeCursor } = this.engine.checkpoint({
      kind: "pull", current: currentCursor,
      window: window.map(item => item.state.updatedSeq),
      deferred: deferred.map(item => item.state.updatedSeq),
      target: finalTargetCursor,
    });
    if (safeCursor <= currentCursor) {
      return currentCursor;
    }

    await store.setCursor(safeCursor);
    return safeCursor;
  }

  private loadFileSelection(store: SyncPullStore, scanForInclusions = true): Promise<DeviceFileSelection> {
    return DeviceFileSelection.load(store, this.deps.isDeviceFileExcluded, this.deps.onRollbackDetected, scanForInclusions);
  }

  async hasNewlyIncludedFiles(): Promise<boolean> {
    const store = this.deps.getSyncStore();
    if (!store) return false;
    const version = this.deps.getDeviceFileRulesVersion?.();
    if (this.alreadyChecked(store, version)) return false;
    const selection = await this.loadFileSelection(store);
    this.rememberSelection(store, version, selection);
    return selection.newlyIncluded.size > 0;
  }

  private rememberSelection(store: SyncPullStore, version: number | undefined, selection: DeviceFileSelection) {
    // A folder can be renamed without changing the device rules.
    this.checkedSelection = version !== undefined && !selection.newlyIncluded.size && !selection.hasStorageExclusions
      ? { store, version } : undefined;
  }

  private alreadyChecked(store: SyncPullStore, version: number | undefined): boolean {
    return version !== undefined && this.checkedSelection?.store === store && this.checkedSelection.version === version;
  }

  private captureFileRules(mode: PullMode = "bidirectional") {
    if (mode !== "read-only") this.deps.assertFileRulesScanned?.();
    return captureDeviceFileRulesVersion(() => this.deps.getDeviceFileRulesVersion?.());
  }

  private async needsExcludedPathReplay(store: SyncPullStore): Promise<boolean> {
    if (!this.deps.vaultAdapter.isExcludedPath) return false;
    for (const remote of await store.listRemoteStates()) {
      if (!remote.path ||
          this.deps.shouldApplyRemotePath?.(remote.path, remote.deleted) === false ||
          await store.getDirtyEntryMutation(remote.entryId)) continue;
      const local = await store.getLocalStateById(remote.entryId);
      if (local && local.deleted === remote.deleted && local.blobId === remote.blobId &&
          local.hash === remote.hash && (local.path === remote.path ||
          (local.path && await this.deps.vaultAdapter.areSameFilePaths?.(local.path, remote.path)))) continue;
      if (!await this.deps.vaultAdapter.isExcludedPath(remote.path)) return true;
    }
    return false;
  }
}

export type PullVaultAdapter = PullEntryStateVaultAdapter;

function normalizePositiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }

  return Math.max(1, Math.floor(value));
}

function manifestKey(item: PullEntryStateManifestItem): string {
  return stateKey(item.state);
}

function stateKey(state: { entryId: string; revision: number }): string {
  return JSON.stringify([state.entryId, state.revision]);
}
