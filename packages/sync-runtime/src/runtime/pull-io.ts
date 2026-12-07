import type { RuntimeIO, OpenPull } from "../wasm/operation-ports";
import { syncStateCoordinator } from "../state/coordination";
import { captureDeviceFileRulesVersion } from "../rules/device-file-rules-version";
import type { PullMode } from "../pull-contracts";
import type { Operations } from "../wasm/bindings.js";
import { getAvailableConflictCopyPath } from "../conflict/conflict-file";
import { downloadSizes } from "../content-storage/sizes";
import { decryptSyncMetadata } from "../crypto/crypto";
import { metadataContextFromPendingMutation } from "../crypto/mutation-metadata";
import { LocalFilesChangedError, RecoveryPendingDependenciesError, SyncStateChangedError } from "../errors";
import { SyncEventRecorder } from "./local-events";
import { WriteRecovery } from "../recovery/journal";
import { SyncRealtimeError, type SyncRealtimeSession } from "../remote/realtime/protocol";
import type { PullIO, PullOptions, SelectionIO } from "../wasm/pull-ports";
import { unsigned } from "../wasm/values";
import { diskHash, PullPayload } from "./pull-content";
import type { PullDeps, SyncPullStore } from "./pull-deps";
import { preparePendingTextMerge } from "./pull-merge";
import { applyPull } from "./pull-storage";

function createPullIO(
  deps: PullDeps, store: SyncPullStore, session: Pick<SyncRealtimeSession, "listEntryStates">,
  recovery: WriteRecovery, selection: SelectionIO, check: () => void, progress: PullDeps["onProgress"],
): PullIO {
  const vault = deps.vaultAdapter;
  const reserved = new Set<string>();
  const payloads = new Map<number, PullPayload>();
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
    resetClaims: () => reserved.clear(),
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
    apply: (slot, app) => applyPull(deps, store, recovery, payload(slot), app, check),
    recordChanged: async (slot, error) => {
      if (error instanceof LocalFilesChangedError) await record(slot, error.paths);
    },
  };
}

type Session = Pick<SyncRealtimeSession, "listEntryStates">;

export function bindPull(ops: () => Operations, host: RuntimeIO, deps: PullDeps) {
  let checked: { store: SyncPullStore; version: number } | undefined;
  const recovery = new WriteRecovery(deps);

  async function recoverPendingWrites() {
    const store = deps.getSyncStore();
    if (store) await recovery.recover(store);
  }

  async function hasNewlyIncludedFiles() {
    const store = deps.getSyncStore();
    const version = deps.getDeviceFileRulesVersion?.();
    if (!store || cached(store, version)) return false;
    return ops().hasNewlyIncludedFiles(selection(store, version));
  }

  async function recoverEntryStates(session: Session, ids: string[], progress = deps.onProgress) {
    const { state, open } = prepare(session, progress);
    await ops().recoverEntryStates(host, state, ids, open);
  }

  async function pullOnce(session: Session, progress = deps.onProgress, mode: PullMode | "history" = "bidirectional") {
    const { state, open } = prepare(session, progress);
    const kind = mode === "read-only" ? "readOnly" : mode === "history" ? "history" : "scheduled";
    return ops().pullOnce(host, state, kind, open);
  }

  function cached(store: SyncPullStore, version?: number) {
    return version !== undefined && checked?.store === store && checked.version === version;
  }

  function selection(store: SyncPullStore, version?: number): SelectionIO {
    // Storage exclusions can change independently of the device rule version.
    let storageExcluded = false;
    return {
      markers: async () => await store.deferredFiles?.list() ?? [],
      excluded: async path => {
        const decision = deps.isDeviceFileExcluded?.(path) ?? false;
        if (typeof decision === "boolean") return decision;
        const excluded = await decision;
        if (excluded) {
          storageExcluded = true;
          checked = undefined;
        }
        return excluded;
      },
      remember: clear => {
        checked = !clear && !storageExcluded && version !== undefined ? { store, version } : undefined;
      },
    };
  }

  function prepare(session: Session, progress: PullDeps["onProgress"]) {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    const open: OpenPull = () => {
      if (deps.getSyncStore() !== store) throw new Error("Sync store changed during pull.");
      const rules = captureDeviceFileRulesVersion(() => deps.getDeviceFileRulesVersion?.());
      const options: PullOptions = {
        atomicWrites: !!deps.vaultAdapter.atomicWrites,
        selection: !!store.deferredFiles && !!deps.isDeviceFileExcluded,
        scan: !cached(store, rules.version),
        checkExclusions: !!deps.vaultAdapter.isExcludedPath,
        concurrency: limit(deps.prepareConcurrency ?? 10, 1),
        windowSize: limit(deps.applyWindowSize ?? 100, 100),
      };
      const io = createPullIO(deps, store, session, recovery, selection(store, rules.version),
        rules.assertCurrent, progress);
      return [io, options];
    };
    return { state: syncStateCoordinator(store), open };
  }
  return { recoverPendingWrites, hasNewlyIncludedFiles, recoverEntryStates, pullOnce };
}

function limit(value: number, fallback: number) {
  return Number.isFinite(value) && value >= 1 ? Math.min(0xffffffff, Math.floor(value)) : fallback;
}
