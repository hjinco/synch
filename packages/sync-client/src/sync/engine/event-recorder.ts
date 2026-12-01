import { metadataContextFromPendingMutation } from "../core/mutation-metadata";
import {
  type SyncContentRuntime,
  type SyncContentRuntimeDeps,
} from "../core/content-runtime";
import { decryptSyncMetadata } from "../core/crypto";
import type { SyncEventGateLike } from "./event-gate";
import {
  localStateForMatchingHash,
  type LocalFileStat,
  planServerBackedDelete,
  queueLocalDeleteMutation,
  queueLocalFileUpsert,
  pathForLocalEdit,
} from "../core/mutation-queue";
import type { SyncVaultPathAliases } from "../vault/ports";
import type {
  LocalSyncEntryRow,
  RemoteSyncEntryRow,
} from "../store/store";
import type {
  SyncEntryStore,
  SyncLocalEntryStore,
  SyncMutationStore,
  SyncRemoteEntryStore,
} from "../store/ports";
import { withSyncState } from "./sync-state-coordinator";
import { shouldRequireBaseBlob } from "./text-merge-policy";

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
  private readonly contentRuntime: SyncContentRuntime;

  constructor(private readonly deps: SyncEventRecorderDeps) {
    this.contentRuntime = deps.contentRuntime;
  }

  async recordUpsert(
    path: string,
    bytes: Uint8Array,
    localStat: LocalFileStat | null = null,
  ): Promise<boolean> {
    if (this.isSuppressed(path)) {
      return false;
    }

    return await withSyncState(this.requireStore(), { paths: [path] }, async () => {
      const hash = await this.contentRuntime.hash(bytes);
      return await this.recordUpsertWithHash(path, hash, localStat);
    });
  }

  async recordUpsertFromFile(
    path: string,
    readBytes: () => Promise<Uint8Array>,
    localStat: LocalFileStat | null = null,
  ): Promise<boolean> {
    if (this.isSuppressed(path)) {
      return false;
    }

    // Admit bytes before acquiring state keys: a prepared pull may hold the
    // byte budget while waiting for these same keys to apply and release it.
    return await this.contentRuntime.withReservation(localStat?.size ?? 0, async () =>
      await withSyncState(this.requireStore(), { paths: [path] }, async () => {
        if (this.isSuppressed(path)) return false;
        const hash = await this.contentRuntime.hash(await readBytes());
        return await this.recordUpsertWithHash(path, hash, localStat);
      }),
    );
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

  async recordRename(
    oldPath: string,
    nextPath: string,
    bytes: Uint8Array,
    localStat: LocalFileStat | null = null,
  ): Promise<boolean> {
    if (this.isSuppressed(oldPath) || this.isSuppressed(nextPath)) {
      return false;
    }

    return await withSyncState(this.requireStore(), { paths: [oldPath, nextPath] }, async () => {
      const hash = await this.contentRuntime.hash(bytes);
      return await this.recordRenameWithHash(oldPath, nextPath, hash, localStat);
    });
  }

  async recordRenameFromFile(
    oldPath: string,
    nextPath: string,
    readBytes: () => Promise<Uint8Array>,
    localStat: LocalFileStat | null = null,
  ): Promise<boolean> {
    if (this.isSuppressed(oldPath) || this.isSuppressed(nextPath)) {
      return false;
    }

    return await this.contentRuntime.withReservation(localStat?.size ?? 0, async () =>
      await withSyncState(this.requireStore(), { paths: [oldPath, nextPath] }, async () => {
        if (this.isSuppressed(oldPath) || this.isSuppressed(nextPath)) return false;
        const hash = await this.contentRuntime.hash(await readBytes());
        return await this.recordRenameWithHash(oldPath, nextPath, hash, localStat);
      }),
    );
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

    const deletion = planServerBackedDelete(remote, path);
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
