import type { SyncContentRuntimeDeps } from "../../content/content-runtime";
import { decryptSyncMetadata } from "../../crypto/crypto";
import { shouldRequireBaseBlob } from "../../conflict/text-merge-policy";
import { withSyncState } from "../../state/concurrency/coordinator";
import { localStateForMatchingHash, planServerBackedDelete, type LocalFileStat } from "../../state/entry/local";
import { queueLocalDeleteMutation, queueLocalFileUpsert } from "../../state/mutation/build";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type {
  SyncEntryStore,
  SyncLocalEntryStore,
  SyncMutationStore,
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
    Pick<
      SyncMutationStore,
      | "getDirtyEntryMutation"
      | "listDirtyEntries"
      | "markEntryClean"
      | "replaceDirtyEntry"
    > {}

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
  ): Promise<boolean> {
    return this.recordContent(path, readBytes, localStat);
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
  ): Promise<boolean> {
    return this.recordContent(nextPath, readBytes, localStat, oldPath);
  }

  private async recordContent(
    path: string,
    content: Uint8Array | (() => Promise<Uint8Array>),
    localStat: LocalFileStat | null,
    oldPath?: string,
  ): Promise<boolean> {
    const paths = oldPath === undefined ? [path] : [oldPath, path];
    const suppressed = () => paths.some((eventPath) => this.isSuppressed(eventPath));
    if (suppressed()) return false;

    const job = typeof content === "function"
      ? this.deps.contentRuntime.fileHash(path, localStat?.size ?? 0, content)
      : { bytes: 0, run: () => this.deps.contentRuntime.hash(content) };
    const record = () => withSyncState(this.requireStore(), { paths }, async () => {
      if (suppressed()) return false;
      const hash = await job.run();
      return oldPath === undefined
        ? this.recordUpsertWithHash(path, hash, localStat)
        : this.recordRenameWithHash(oldPath, path, hash, localStat);
    });

    // A pull may already hold the byte budget while waiting for the same paths.
    // Reserve before locking when this event still needs to read the file.
    return typeof content === "function"
      ? this.deps.contentRuntime.withReservation(job.bytes, record)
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
    const matched = localStateForMatchingHash(existing, hash, localStat);
    if (matched && (source !== "rename" || matched.path === path)) {
      const pending = await store.getDirtyEntryMutation(matched.entryId);
      if (!pending || (pending.op === "upsert" && pending.hash === hash)) {
        if (matched !== existing) await store.applyLocalState(matched);
        return false;
      }
    }

    const queued = await queueLocalFileUpsert(store, {
      remoteVaultKey: this.deps.getRemoteVaultKey(),
      path: source === "rename" ? path : await pathForLocalEdit({
        path, localPath: existing?.path, remotePath: remote?.path, vault: this.deps,
        getPending: () => store.getDirtyEntryMutation(entryId), getRemoteVaultKey: this.deps.getRemoteVaultKey,
      }),
      entryId,
      base: remote,
      previousLocal: existing,
      hash,
      requireBaseBlob: source !== "pull" && shouldRequireBaseBlob(path, remote),
    }, path, localStat);
    await store.applyLocalState(queued.local);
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

    await store.markEntryClean(existing.entryId);
    const remote = await store.getRemoteStateById(existing.entryId);

    const deletion = planServerBackedDelete(remote, path, Date.now);
    if (!deletion) {
      await store.deleteEntry(existing.entryId);
      return false;
    }

    await store.applyLocalState(deletion.local);
    await queueLocalDeleteMutation(store, {
      ...deletion.mutation,
      remoteVaultKey: this.deps.getRemoteVaultKey(),
    });
    return true;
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
