import { wasmPath } from "../rules/wasm-path";
import { wasmRuntime } from "../wasm/runtime";
import type { LocalEvent } from "../wasm/local-ports";
import { localIO } from "../state/mutation-io";
import type { LocalFileStat } from "../entries";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { readNativeFile, FILE_CHUNK_BYTES } from "../content/native-files";
import { retrySyncStateWork, withSyncState } from "../state/concurrency/coordinator";
import type {
  SyncEntryStore,
  SyncLocalEntryStore,
  SyncMutationStore,
  SyncReconcileStore,
  SyncRemoteEntryStore,
} from "../store/ports";
import type { SyncEventGateLike } from "../vault/event-gate";
import type { SyncVaultPathAliases } from "../vault/ports";

export interface SyncEventRecorderDeps extends SyncContentRuntimeDeps, SyncVaultPathAliases {
  getSyncStore: () => SyncEventRecorderStore | null;
  getRemoteVaultKey: () => Uint8Array;
  eventGate?: Pick<SyncEventGateLike, "isSuppressed">;
  /** Hosts with filesystem exclusions must not delete remote-only entries. */
  requireLocalStateForDelete?: boolean;
}

export interface SyncEventRecorderStore
  extends Pick<SyncEntryStore, "deleteEntry" | "getEntryById" | "getEntryByPath" | "getOrCreateEntryId">,
    Pick<
      SyncLocalEntryStore,
      "applyLocalState" | "getLocalStateById" | "getLocalStateByPath"
    >,
    Pick<
      SyncRemoteEntryStore,
      "getRemoteStateById"
    >,
    Pick<SyncReconcileStore, "applyReconcileEntryUpdates">,
    Pick<SyncMutationStore, "getDirtyEntryMutation" | "listDirtyEntries"> {}

type CurrentFile = () => LocalFileStat & { path: string };

export class SyncEventRecorder {
  constructor(private readonly deps: SyncEventRecorderDeps) {}

  recordUpsert(
    path: string,
    bytes: Uint8Array,
    localStat: LocalFileStat | null = null,
  ): Promise<boolean> {
    return this.recordContent(path, bytes, localStat);
  }

  recordUpsertFromFile(
    path: string,
    readBytes: () => Promise<Uint8Array>,
    localStat: LocalFileStat | null = null,
    currentFile?: CurrentFile,
  ): Promise<boolean> {
    return this.recordContent(path, readBytes, localStat, undefined, currentFile);
  }

  recordRename(
    oldPath: string,
    nextPath: string,
    bytes: Uint8Array,
    localStat: LocalFileStat | null = null,
  ): Promise<boolean> {
    return this.recordContent(nextPath, bytes, localStat, oldPath);
  }

  recordRenameFromFile(
    oldPath: string,
    nextPath: string,
    readBytes: () => Promise<Uint8Array>,
    localStat: LocalFileStat | null = null,
    currentFile?: CurrentFile,
  ): Promise<boolean> {
    return this.recordContent(nextPath, readBytes, localStat, oldPath, currentFile);
  }

  private async recordContent(
    path: string,
    content: Uint8Array | (() => Promise<Uint8Array>),
    localStat: LocalFileStat | null,
    oldPath?: string,
    currentFile?: CurrentFile,
  ): Promise<boolean> {
    const paths = oldPath === undefined ? [path] : [oldPath, path];
    const suppressed = () => paths.some((eventPath) => this.isSuppressed(eventPath));
    if (suppressed()) return false;

    // Keep event paths for identity and locking. Only the live file can tell us
    // where to read after another rename while waiting for admission.
    const runtime = this.deps.contentRuntime;
    const native = currentFile && await runtime.nativeReader(localStat?.size ?? 0);
    const record = () => withSyncState(this.requireStore(), { paths }, async () => {
      if (suppressed()) return false;
      const { hash, stat } = await retrySyncStateWork(async () => {
        const stat = currentFile?.();
        if (native && stat) return readNativeFile(native, stat.path);
        const hash = typeof content === "function"
          ? (await runtime.hashAndReturnBytes(await content())).hash
          : await runtime.hash(content);
        return { hash, stat: stat ?? localStat };
      });
      if (suppressed()) return false;
      return this.record(path, {
        kind: "write", hash, oldPath, duringPull: false,
        stat: stat && { mtime: stat.mtime, size: stat.size },
      });
    });

    // A pull may already hold the byte budget while waiting for the same paths.
    // Reserve before locking when this event still needs to read the file.
    return typeof content === "function"
      ? runtime.withReservation(native ? FILE_CHUNK_BYTES : localStat?.size ?? 0, record)
      : record();
  }

  /** The pull already holds a byte reservation. Read after locking the path
   * so a delayed observation cannot replace a newer queued edit. A legacy
   * entry without a cached merge base can still produce a conflict copy. */
  async recordFileDuringPull(path: string, readHash: () => Promise<string | null>): Promise<boolean> {
    return await withSyncState(this.requireStore(), { paths: [path] }, async () => {
      const hash = await readHash();
      if (this.isSuppressed(path)) return false;
      return hash === null ? this.remove(path) : this.record(path, { kind: "write", hash, stat: null, duringPull: true });
    });
  }

  async recordDelete(path: string): Promise<boolean> {
    if (this.isSuppressed(path)) return false;
    return withSyncState(this.requireStore(), { paths: [path] }, async () =>
      !this.isSuppressed(path) && this.remove(path));
  }

  private remove(path: string) {
    return this.record(path, { kind: "delete", localOnly: !!this.deps.requireLocalStateForDelete });
  }

  private async record(path: string, event: LocalEvent) {
    const store = this.requireStore();
    const io = localIO(() => this.deps.getRemoteVaultKey(), this.deps);
    try {
      return await wasmRuntime().recordLocal({
        ...io,
        localAt: path => store.getLocalStateByPath(path),
        local: id => store.getLocalStateById(id),
        visible: async path => (await store.getEntryByPath(path))?.entryId ?? null,
        remote: id => store.getRemoteStateById(id),
        identify: path => store.getOrCreateEntryId(path),
        dirty: id => store.getDirtyEntryMutation(id),
        deletes: async () => (await store.listDirtyEntries()).filter(p => p.op === "delete"),
        forget: id => store.deleteEntry(id),
        refresh: row => store.applyLocalState(row),
        apply: update => store.applyReconcileEntryUpdates([update]),
      }, wasmPath(path), event);
    } finally {
      io.dispose();
    }
  }

  private isSuppressed(path: string): boolean {
    return this.deps.eventGate?.isSuppressed(path) ?? false;
  }

  private requireStore(): SyncEventRecorderStore {
    const store = this.deps.getSyncStore();
    if (!store) {
      throw new Error("Sync store is not initialized.");
    }

    return store;
  }
}
