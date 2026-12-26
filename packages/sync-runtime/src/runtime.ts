import { createSyncEngine, type SyncEngine } from "./engine";
import { toEngineDeps, type SyncRuntimeDeps } from "./host/platform";
import type { SyncStore } from "./store";
import type { PresenceSelection } from "./transport/realtime/contracts";
import type {
  DeletedEntryPageCursor,
  DeletedEntryRef,
  EntryVersion,
  EntryVersionPageCursor,
  SyncDeletedEntriesPage,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntriesRestoreResult,
  SyncEntryVersionPreview,
  SyncEntryVersionsPage,
} from "./types";

export interface SyncPresence {
  readonly entryIds: (paths: readonly string[]) => Promise<Array<string | null>>;
  readonly path: (entryId: string) => Promise<string | null>;
  /** An empty list watches availability only. Pass null to unsubscribe. */
  readonly watch: (entryIds: string[] | null) => void;
  readonly update: (entryId: string, selection: PresenceSelection) => void;
  readonly clear: () => void;
}

interface PageOptions<Cursor> {
  before: Cursor | null;
  limit: number;
}

export interface SyncHistory {
  readonly versions: {
    readonly list: (path: string, options: PageOptions<EntryVersionPageCursor>) => Promise<SyncEntryVersionsPage | null>;
    readonly preview: (path: string, version: EntryVersion) => Promise<SyncEntryVersionPreview>;
    readonly restore: (path: string, version: EntryVersion) => Promise<void>;
  };
  readonly deleted: {
    readonly list: (options: PageOptions<DeletedEntryPageCursor>) => Promise<SyncDeletedEntriesPage>;
    readonly preview: (entryId: string, fallbackPath: string) => Promise<SyncEntryVersionPreview>;
    readonly restore: (entries: DeletedEntryRef[]) => Promise<SyncDeletedEntriesRestoreResult>;
    readonly purge: (entries: DeletedEntryRef[]) => Promise<SyncDeletedEntriesPurgeResult>;
  };
}

export type RuleUpdateResult = "unchanged" | "changed" | "paused";

export interface SyncRuleUpdates {
  /**
   * Call invalidate before persisting a change. Return "paused" to skip its scan.
   * A save with no changes leaves earlier pending work intact.
   */
  readonly update: (save: (context: { invalidate: () => void }) => Promise<RuleUpdateResult>) => Promise<void>;
  readonly reconcile: () => Promise<void>;
}

export class SyncRuntime {
  readonly #engine: SyncEngine;

  constructor(deps: SyncRuntimeDeps) {
    this.#engine = createSyncEngine(toEngineDeps(deps));
  }

  readonly presence: SyncPresence = {
    entryIds: paths => this.#engine.getPresenceEntryIds(paths),
    path: entryId => this.#engine.getPresencePath(entryId),
    watch: ids => this.#engine.setPresenceWatch(ids),
    update: (id, selection) => this.#engine.updatePresence(id, selection),
    clear: () => this.#engine.clearPresence(),
  };

  readonly history: SyncHistory = {
    versions: {
      list: (path, { before, limit }) => this.#engine.listEntryVersionsForPath(path, before, limit),
      preview: (path, version) => this.#engine.previewEntryVersionForPath(path, version),
      restore: (path, version) => this.#engine.restoreEntryVersionForPath(path, version),
    },
    deleted: {
      list: ({ before, limit }) => this.#engine.listDeletedEntries(before, limit),
      preview: (id, fallback) => this.#engine.previewDeletedEntry(id, fallback),
      restore: entries => this.#engine.restoreDeletedEntries(entries),
      purge: entries => this.#engine.purgeDeletedEntries(entries),
    },
  };

  readonly rules: SyncRuleUpdates = {
    update: save => this.#engine.updateDeviceFileRules(async invalidate =>
      await save({ invalidate }) === "changed"),
    reconcile: () => this.#engine.reconcileAfterFileRuleChange(),
  };

  hasStore() { return this.#engine.hasStore(); }
  /** Takes ownership of the store, closing a new handle if initialization fails. */
  attachVault(store: SyncStore, remoteVaultId: string, signal?: AbortSignal): Promise<string> {
    return this.#engine.attachVault(store, remoteVaultId, signal ? { signal } : undefined);
  }
  closeStore() { return this.#engine.closeStore(); }
  readLocalVaultId() { return this.#engine.readLocalVaultId(); }
  detachLocalVaultFromServer() { return this.#engine.detachLocalVaultFromServer(); }
  registerVaultEvents() { this.#engine.registerVaultEvents(); }
  listBlockedSyncFiles() { return this.#engine.listBlockedSyncFiles(); }

  dispose({ drain = "skip" }: { drain?: "flush" | "skip" } = {}) {
    return this.#engine.disposeSession(drain === "flush");
  }
  hasInFlightSync() { return this.#engine.hasInFlightSync(); }
  drain() { return this.#engine.drain(); }

  start() { return this.#engine.startAutoSync(); }
  resume() { return this.#engine.resumeAutoSync(); }
  syncNow() { return this.#engine.syncNow(); }
  /** Stop automatic sync while keeping on-demand history available. */
  pause() { this.#engine.stopAutoSync("auto-sync"); }
  /** Stop all sessions without disposing the runtime. */
  stop() { this.#engine.stopAutoSync("all-sessions"); }
}
