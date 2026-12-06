import { wasmRuntime } from "../wasm/runtime";
import { choice, index, record, unsigned } from "../wasm/values";
import type { EntryStatePageCursor } from "../remote/changes";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import { SyncWorkProgress } from "../diagnostics/work-progress";
import { WriteRecovery } from "../recovery/journal";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import { captureDeviceFileRulesVersion } from "../rules/device-file-rules-version";
import type { SyncCursorStore, SyncRemoteEntryStore, SyncStore } from "../store/ports";
import type {
  PullEntryStateApplierDeps,
  PullEntryStateApplyResult,
  PullEntryStateManifestItem,
  PullEntryStateStore,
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
  private checkedSelection?: { store: SyncPullStore; version: number };
  private readonly entryStateApplier: PullEntryStateApplier;
  private readonly writeRecovery: WriteRecovery;

  constructor(private readonly deps: SyncPullServiceDeps) {
    this.writeRecovery = new WriteRecovery(deps);
    this.entryStateApplier = new PullEntryStateApplier(deps, this.writeRecovery);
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
    const cursor = await store.getCursor();
    // Excluded paths keep remote metadata without claiming it was applied.
    // When a path becomes available, replay a fresh authenticated snapshot;
    // never reset the persisted checkpoint or apply stale cached remote data.
    const selection = await this.loadFileSelection(store, !this.alreadyChecked(store, version));
    const recovering = selection.newlyIncluded.size > 0;
    const requestCursor = await this.needsExcludedPathReplay(store) ? 0 : cursor;
    const progress = new SyncWorkProgress("pull");
    await onProgress(progress.snapshot());
    let window: PullEntryStateManifestItem[] = [];
    const size = normalizePositiveInteger(this.deps.applyWindowSize, DEFAULT_PULL_APPLY_WINDOW);
    const { PullRun } = wasmRuntime();
    const run = new PullRun(BigInt(unsigned(cursor)), Math.min(size, 0xffffffff), recovering);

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
      const fresh = run.receive(page.entries.map(stateKey));
      const entries = Array.from(fresh, i => page.entries[index(i, page.entries.length)]);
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
      try {
        for (;;) {
          const result = await pendingPage;
          if (!result.ok) throw result.error;
          const { page, items } = result.value;
          checkSelection();
          window.push(...items);
          const action = choice(run.page(BigInt(unsigned(page.targetCursor)), page.hasMore, window.length),
            "buffer", "apply", "include-deferred", "finish");
          // Only metadata may run ahead of the current window and its durable checkpoint.
          if (page.hasMore) pendingPage = startPage(page.targetCursor, page.nextAfter);
          progress.register(items.map(manifestKey));
          if (action === "include-deferred") {
            window = await this.includeDeferredFiles(session, store, window, selection.newlyIncluded, page.targetCursor, progress);
          }
          if (!page.hasMore) progress.seal();
          await onProgress(progress.snapshot());

          if (action === "apply" || action === "include-deferred") {
            checkSelection();
            remoteStatesMayHaveChanged = true;
            const applied = await selection.applyWindow(window, (items) =>
              this.entryStateApplier.applyManifestWindow(store, token, items, {
                finalWindow: !page.hasMore, selection, checkSelection, mode,
              }));
            const { deferred, completedStates, ...totals } = applied;
            const write = run.applied(JSON.stringify({
              window: window.map(item => item.state.updatedSeq),
              deferred: deferred.map(item => item.state.updatedSeq),
              totals,
            }));
            if (write !== undefined) await store.setCursor(unsigned(Number(write)));
            progress.complete(completedStates.map(stateKey));
            progress.complete(window.filter(item => item.contextOnly).map(manifestKey));
            window = deferred;
            await onProgress(progress.snapshot());
          }
          if (!page.hasMore) break;
        }
      } finally {
        // A prefetched page still uses the run and crypto, even if application failed.
        await pendingPage;
        if (selection.hasStorageExclusions) this.checkedSelection = undefined;
        if (remoteStatesMayHaveChanged) this.deps.onRemoteStatesChange?.();
      }

      checkSelection();
      this.rememberSelection(store, version, selection);
      const durable = run.needsFinalCursor() ? unsigned(await store.getCursor()) : undefined;
      const summary = record(JSON.parse(run.finish(durable === undefined ? undefined : BigInt(durable))));
      const result = {
        cursor: unsigned(summary.cursor),
        entriesApplied: unsigned(summary.entriesApplied),
        filesWritten: unsigned(summary.filesWritten),
        filesDeleted: unsigned(summary.filesDeleted),
        conflictsCreated: unsigned(summary.conflictsCreated),
      };
      if (durable !== undefined && result.cursor > durable) await store.setCursor(result.cursor);
      return result;
    } finally {
      run.free();
    }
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
