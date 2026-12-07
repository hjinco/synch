import { getAvailableConflictCopyPath } from "../conflict/conflict-file";
import { downloadSizes } from "../content-storage/sizes";
import { decryptSyncMetadata } from "../crypto/crypto";
import { metadataContextFromPendingMutation } from "../crypto/mutation-metadata";
import { LocalFilesChangedError, RecoveryPendingDependenciesError, SyncStateChangedError } from "../errors";
import { SyncEventRecorder } from "../local/events/recorder";
import type { WriteRecovery } from "../recovery/journal";
import { SyncRealtimeError, type SyncRealtimeSession } from "../remote/realtime/protocol";
import { syncStateCoordinator, type SyncStateSnapshot } from "../state/concurrency/coordinator";
import type { PullIO, SelectionIO } from "../wasm/pull-ports";
import { unsigned } from "../wasm/values";
import { diskHash, PullPayload } from "./pull-content";
import type { SyncPullServiceDeps, SyncPullStore } from "./pull-deps";
import { preparePendingTextMerge } from "./pull-merge";
import { applyPull } from "./pull-storage";

export function createPullIO(
  deps: SyncPullServiceDeps, store: SyncPullStore, session: Pick<SyncRealtimeSession, "listEntryStates">,
  recovery: WriteRecovery, selection: SelectionIO, check: () => void, progress: SyncPullServiceDeps["onProgress"],
): PullIO {
  const vault = deps.vaultAdapter;
  const reserved = new Set<string>();
  const payloads = new Map<number, PullPayload>();
  let watch: SyncStateSnapshot;
  let vaultId: string;
  const payload = (slot: number) => {
    const value = payloads.get(slot);
    if (!value) throw new Error("Missing pull reservation");
    return value;
  };
  const record = async (slot: number, paths: string[]) => {
    const recorder = new SyncEventRecorder({
      getSyncStore: () => store, areSameFilePaths: vault.areSameFilePaths?.bind(vault),
      requireLocalStateForDelete: true, getRemoteVaultKey: () => deps.getRemoteVaultKey(),
      contentRuntime: deps.contentRuntime,
    });
    for (const path of paths) {
      if (await recorder.recordFileDuringPull(path, () => diskHash(deps, path, payload(slot).reservation))) {
        deps.onLocalMutationQueued?.();
      }
    }
  };
  return {
    ...selection, check, record,
    cursor: async () => unsigned(await store.getCursor()),
    checkpoint: cursor => store.setCursor(unsigned(cursor)),
    entry: id => store.getEntryById(id),
    owner: path => store.getEntryByPath(path),
    remote: id => store.getRemoteStateById(id),
    remotes: () => store.listRemoteStates(),
    local: id => store.getLocalStateById(id),
    localAt: path => store.getLocalStateByPath(path),
    stored: id => store.getEntryStateById(id),
    dirty: id => store.getDirtyEntryMutation(id),
    mutations: () => store.listDirtyEntries(),
    lookupMarkers: async ids => await store.deferredFiles?.getMany(ids) ?? ids.map(() => undefined),
    saveMarkers: async files => { await store.deferredFiles?.put(files); },
    removeMarkers: async ids => { await store.deferredFiles?.remove(ids); },
    recover: () => recovery.recover(store),
    authorize: async () => { vaultId = (await deps.getSyncToken()).vaultId; },
    list: async request => {
      const page = await session.listEntryStates(request);
      unsigned(page.targetCursor);
      // JSON would silently turn a non-finite size into an absent size hint.
      for (const entry of page.entries) {
        if (entry.blobSize != null && !Number.isFinite(entry.blobSize)) {
          throw new Error(`Entry state ${entry.entryId} has an invalid blob size.`);
        }
      }
      return page;
    },
    decrypt: state => decryptSyncMetadata(deps.getRemoteVaultKey(), state.encryptedMetadata, {
      entryId: state.entryId, revision: state.revision, op: state.deleted ? "delete" : "upsert", blobId: state.blobId,
    }),
    progress: async value => { await progress?.({ direction: "pull", ...value }); },
    behind: () => new SyncRealtimeError("cursor_ahead_of_server", "Recovery snapshot is behind this device's sync history."),
    waiting: ids => new RecoveryPendingDependenciesError(ids),
    changed: () => deps.onRemoteStatesChange?.(),
    rollback: event => deps.onRollbackDetected?.(event),
    hidden: async path => !!await vault.isExcludedPath?.(path),
    allowed: (path, deleted) => deps.shouldApplyRemotePath?.(path, deleted) !== false,
    managed: path => !!deps.shouldUseLatestRemoteVersion?.(path),
    same: async (a, b) => !!await vault.areSameFilePaths?.(a, b),
    pendingMetadata: pending => decryptSyncMetadata(deps.getRemoteVaultKey(), pending.encryptedMetadata,
      metadataContextFromPendingMutation(pending)),
    exists: path => vault.exists(path),
    conflictPath: (path, collision) => getAvailableConflictCopyPath(collision ? {
      exists: async candidate => !!await vault.isExcludedPath?.(candidate) || await vault.exists(candidate),
    } : vault, path, deps.now, reserved),
    claim: path => { reserved.add(path); },
    watch: () => { reserved.clear(); watch = syncStateCoordinator(store).watch(); },
    dispose: () => watch.dispose(),
    retry: error => error instanceof SyncStateChangedError,
    stale: () => new SyncStateChangedError(),
    estimate: async (sizes, paths) => {
      let bytes = sizes.reduce((sum, size) => sum + downloadSizes(size).workingBytes, 0);
      for (const path of paths) if (await vault.exists(path)) bytes += (await vault.getFileSize(path)) * 8;
      return bytes;
    },
    reserve: async (slot, bytes) => { payloads.set(slot, new PullPayload(await deps.contentRuntime.reserve(bytes))); },
    release: slot => {
      const { reservation } = payload(slot);
      payloads.delete(slot);
      reservation.release();
    },
    hash: (slot, path) => diskHash(deps, path, payload(slot).reservation),
    content: (slot, plan) => payload(slot).load(deps, store, vaultId, plan, check),
    merge: async (slot, id, pending, base, mergeBytes) => {
      const group = payload(slot);
      const blob = group.blob(id);
      const merge = await preparePendingTextMerge(deps, store, blob.plan, pending, base, blob.bytes, mergeBytes, group.reservation);
      if (merge) blob.merge = merge;
      return merge?.kind ?? null;
    },
    policy: () => deps.getConflictPolicy?.() ?? "conflict-copy",
    copy: async (slot, path, destination) => {
      const group = payload(slot);
      group.copies.set(destination, await deps.contentRuntime.withReadBytes(
        await vault.getFileSize(path), () => vault.readBytes(path), async bytes => bytes, group.reservation,
      ));
    },
    failed: (error, files) => {
      if (error instanceof LocalFilesChangedError) return;
      for (const { operation, path } of files) deps.onFileSyncFailed?.({ operation, path, reason: "prepare_failed" });
    },
    apply: async (slot, app) => {
      try {
        return await applyPull(deps, store, recovery, watch, payload(slot), app, check);
      } catch (error) {
        if (error instanceof LocalFilesChangedError) await record(slot, error.paths);
        throw error;
      }
    },
  };
}
