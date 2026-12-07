import { runPlan } from "../../wasm/runtime";
import { flag, record } from "../../wasm/values";
import type { LocalFileStat } from "../../entries";
import type { SyncContentRuntimeDeps } from "../../content/content-runtime";
import { createSyncCryptoContext, decryptSyncMetadata } from "../../crypto/crypto";
import { readNativeFile, FILE_CHUNK_BYTES } from "../../content/native-files";
import { retrySyncStateWork, withSyncState } from "../../state/concurrency/coordinator";
import { buildLocalDelete, queueLocalFileUpsert, withStat } from "../../state/mutation/build";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type {
  SyncEntryStore,
  SyncLocalEntryStore,
  SyncMutationStore,
  SyncReconcileStore,
  SyncRemoteEntryStore,
} from "../../store/ports";
import type { LocalSyncEntryRow, RemoteSyncEntryRow } from "../../store/records";
import type { SyncEventGateLike } from "../../vault/event-gate";
import type { SyncVaultPathAliases } from "../../vault/ports";
import { pathForLocalEdit } from "../mutations/path";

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
      return oldPath === undefined
        ? this.recordUpsertWithHash(path, hash, stat)
        : this.recordRenameWithHash(oldPath, path, hash, stat);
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
      return hash === null
        ? await this.recordDeleteWithState(path)
        : await this.recordUpsertWithHash(path, hash, null, "pull");
    });
  }

  private async recordUpsertWithHash(
    path: string,
    hash: string,
    localStat: LocalFileStat | null,
    source: "edit" | "pull" = "edit",
  ): Promise<boolean> {
    if (this.isSuppressed(path)) return false;
    const store = this.requireStore();
    const existing = await store.getLocalStateByPath(path)
      ?? await this.findPendingDeleteLocalEntryByPath(store, path);
    return this.queueFileUpsert(store, path, hash, localStat, existing, source);
  }

  private async recordRenameWithHash(
    oldPath: string, path: string, hash: string, localStat: LocalFileStat | null,
  ): Promise<boolean> {
    if (this.isSuppressed(oldPath) || this.isSuppressed(path)) return false;
    const store = this.requireStore();
    // A scan can queue a delete before the rename event arrives.
    const existing = await store.getLocalStateByPath(oldPath)
      ?? await store.getLocalStateByPath(path)
      ?? await this.findPendingDeleteLocalEntryByPath(store, oldPath);
    return existing
      ? this.queueFileUpsert(store, path, hash, localStat, existing, "rename")
      : this.recordUpsertWithHash(path, hash, localStat);
  }

  private async queueFileUpsert(
    store: SyncEventRecorderStore,
    path: string,
    hash: string,
    localStat: LocalFileStat | null,
    existing: LocalSyncEntryRow | null,
    source: "edit" | "pull" | "rename",
  ): Promise<boolean> {
    const remote = existing
      ? await store.getRemoteStateById(existing.entryId)
      : await getVisibleRemoteEntryByPath(store, path);
    const entryId = existing?.entryId ?? remote?.entryId ?? (await store.getOrCreateEntryId(path));
    const pending = existing?.hash === hash ? await store.getDirtyEntryMutation(existing.entryId) : null;
    const action = record(runPlan("planLocalChange", {
      kind: "upsert", source, path, hash, existing, base: remote,
      stat: localStat && { mtime: localStat.mtime, size: localStat.size },
      pending: pending ? { op: pending.op, hash: pending.hash } : null,
    }));
    if (action.kind === "ignore") return false;
    if (action.kind === "refresh") {
      if (!existing || !localStat) throw new Error("Invalid local refresh");
      await store.applyLocalState(withStat(existing, localStat));
      return false;
    }
    if (action.kind !== "upsert") throw new Error("Invalid local upsert plan.");

    await queueLocalFileUpsert(store, {
      remoteVaultKey: this.deps.getRemoteVaultKey(),
      path: source === "rename" ? path : await pathForLocalEdit({
        path, localPath: existing?.path, remotePath: remote?.path, vault: this.deps,
        getPending: () => store.getDirtyEntryMutation(entryId), getRemoteVaultKey: this.deps.getRemoteVaultKey,
      }),
      entryId,
      base: remote,
      previousLocal: existing,
      hash,
      requireBaseBlob: flag(action.requireBaseBlob),
    }, path, localStat);
    return true;
  }

  async recordDelete(path: string): Promise<boolean> {
    if (this.isSuppressed(path)) return false;
    return await withSyncState(this.requireStore(), { paths: [path] }, async () =>
      await this.recordDeleteWithState(path),
    );
  }

  private async recordDeleteWithState(path: string): Promise<boolean> {
    if (this.isSuppressed(path)) {
      return false;
    }

    const store = this.requireStore();
    // A remote path can still point to an entry that was renamed locally.
    const existing = this.deps.requireLocalStateForDelete
      ? await store.getLocalStateByPath(path)
      : await store.getEntryByPath(path);
    if (!existing) {
      return false;
    }

    const remote = await store.getRemoteStateById(existing.entryId);

    const action = record(runPlan("planLocalChange", { kind: "delete", base: remote }));
    if (action.kind === "forget") {
      await store.deleteEntry(existing.entryId);
      return false;
    }
    if (action.kind !== "delete" || !remote) throw new Error("Invalid local delete plan.");
    const crypto = createSyncCryptoContext(this.deps.getRemoteVaultKey());
    try {
      await store.applyReconcileEntryUpdates([await buildLocalDelete(remote, path, Date.now(), crypto)]);
      return true;
    } finally {
      crypto.dispose();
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

  private async findPendingDeleteLocalEntryByPath(
    store: SyncEventRecorderStore,
    path: string,
  ): Promise<LocalSyncEntryRow | null> {
    const remoteVaultKey = this.deps.getRemoteVaultKey();

    for (const pending of await store.listDirtyEntries()) {
      if (pending.op !== "delete") {
        continue;
      }

      const metadata = await decryptSyncMetadata(
        remoteVaultKey,
        pending.encryptedMetadata,
        metadataContextFromPendingMutation(pending),
      );
      if (metadata.path !== path) {
        continue;
      }

      return await store.getLocalStateById(pending.entryId);
    }

    return null;
  }
}

async function getVisibleRemoteEntryByPath(
  store: SyncEventRecorderStore,
  path: string,
): Promise<RemoteSyncEntryRow | null> {
  const visible = await store.getEntryByPath(path);
  return visible ? await store.getRemoteStateById(visible.entryId) : null;
}
