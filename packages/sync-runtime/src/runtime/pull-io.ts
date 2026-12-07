import type { OpenPull } from "../wasm/operation-ports";
import { captureDeviceFileRulesVersion } from "../rules/device-file-rules-version";
import type { Operations, PullContent } from "../wasm/bindings.js";
import { wasmRuntime } from "../wasm/runtime";
import { getAvailableConflictCopyPath } from "../conflict/conflict-file";
import { FileTransferLog } from "../diagnostics/file-transfer";
import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import {
  LocalFilesChangedError, PullLocalSnapshotChangedError, RecoveryPendingDependenciesError, SyncStateChangedError,
} from "../errors";
import { eventIO } from "./event-io";
import { WriteRecovery } from "../recovery/journal";
import { SyncRealtimeError, type SyncRealtimeSession } from "../realtime-contracts";
import type { ContentHost, PullIO, PullOptions, SelectionIO } from "../wasm/pull-ports";
import { unsigned } from "../wasm/values";
import type { PullDeps, SyncPullStore } from "./pull-deps";
import { pullWriteIO } from "./pull-write-io";

/** Primitives Rust uses to read, verify, cache and merge pulled content. */
function contentHost(deps: PullDeps, store: SyncPullStore, vaultId: () => string, check: () => void): ContentHost {
  const vault = deps.vaultAdapter;
  const runtime = deps.contentRuntime;
  return {
    reserve: bytes => runtime.reserve(bytes),
    exists: path => vault.exists(path),
    size: path => vault.getFileSize(path),
    read: path => vault.readBytes(path),
    hashFile: (path, size, reservation) => runtime.hashFile(path, size, () => vault.readBytes(path), reservation),
    hash: bytes => runtime.hashAndReturnBytes(bytes),
    transfer: (path, size) => new FileTransferLog(deps.diagnostics, "download", path, size ?? null),
    download: (blobId, transfer) => deps.blobClient.downloadBlob(vaultId(), blobId, transfer, check),
    check,
    cached: blobId => store.getBlob(blobId),
    cache: blob => store.putBlob(blob),
    comparable: (text, path) => vault.canCompareTextForWrite?.(text, path) !== false,
    atomicWrites: !!vault.atomicWrites,
    uuid: () => crypto.randomUUID(),
    now: () => Date.now(),
    snapshotChanged: path => new PullLocalSnapshotChangedError(path),
  };
}

function createPullIO(
  deps: PullDeps, store: SyncPullStore, session: Pick<SyncRealtimeSession, "listEntryStates">,
  recovery: WriteRecovery, selection: SelectionIO, check: () => void, progress: PullDeps["onProgress"],
): PullIO {
  const vault = deps.vaultAdapter;
  const reserved = new Set<string>();
  let vaultId: string | undefined;
  let crypto: SyncCryptoContext | undefined;
  let pulled: PullContent | undefined;
  const cipher = () => (crypto ??= createSyncCryptoContext(deps.getRemoteVaultKey())).share();
  const host = contentHost(deps, store, () => {
    if (vaultId === undefined) throw new Error("Pull is not authorized.");
    return vaultId;
  }, check);
  const content = () => (pulled ??= new (wasmRuntime().PullContent)(host, cipher())).share();
  const events = {
    contentRuntime: deps.contentRuntime,
    getRemoteVaultKey: () => deps.getRemoteVaultKey(),
    areSameFilePaths: vault.areSameFilePaths?.bind(vault),
  };
  return {
    ...selection, check, content,
    observePath: (slot, path) => eventIO(events, store, null, async () => (await content().diskHash(slot, path)) ?? null),
    queued: () => deps.onLocalMutationQueued?.(),
    changedPaths: error => error instanceof LocalFilesChangedError ? error.paths : [],
    cursor: async () => unsigned(await store.getCursor()),
    checkpoint: cursor => store.setCursor(unsigned(cursor)),
    tables: store,
    lookupMarkers: async ids => await store.deferredFiles?.getMany(ids) ?? ids.map(() => undefined),
    saveMarkers: async files => { await store.deferredFiles?.put(files); },
    removeMarkers: async ids => { await store.deferredFiles?.remove(ids); },
    journal: () => recovery.journal(store),
    cipher,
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
    progress: async value => { await progress?.({ direction: "pull", ...value }); },
    behind: () => new SyncRealtimeError("cursor_ahead_of_server", "Recovery snapshot is behind this device's sync history."),
    waiting: ids => new RecoveryPendingDependenciesError(ids),
    changed: () => deps.onRemoteStatesChange?.(),
    rollback: event => deps.onRollbackDetected?.(event),
    hidden: async path => !!await vault.isExcludedPath?.(path),
    allowed: (path, deleted) => deps.shouldApplyRemotePath?.(path, deleted) !== false,
    managed: path => !!deps.shouldUseLatestRemoteVersion?.(path),
    same: async (a, b) => !!await vault.areSameFilePaths?.(a, b),
    exists: path => vault.exists(path),
    conflictPath: (path, collision) => getAvailableConflictCopyPath(collision ? {
      exists: async candidate => !!await vault.isExcludedPath?.(candidate) || await vault.exists(candidate),
    } : vault, path, deps.now, reserved),
    claim: path => { reserved.add(path); },
    resetClaims: () => reserved.clear(),
    retry: error => error instanceof SyncStateChangedError,
    stale: () => new SyncStateChangedError(),
    policy: () => deps.getConflictPolicy?.() ?? "conflict-copy",
    failed: (error, files) => {
      if (error instanceof LocalFilesChangedError) return;
      for (const { operation, path } of files) deps.onFileSyncFailed?.({ operation, path, reason: "prepare_failed" });
    },
    application: slot => pullWriteIO(deps, store, recovery, content, slot, check),
  };
}

type Session = Pick<SyncRealtimeSession, "listEntryStates">;

export function bindPull(ops: () => Operations, deps: PullDeps) {
  let checked: { store: SyncPullStore; version: number } | undefined;
  const recovery = new WriteRecovery(deps);

  function journal() {
    const store = deps.getSyncStore();
    return store ? recovery.journal(store) : undefined;
  }

  async function hasNewlyIncludedFiles() {
    const store = deps.getSyncStore();
    const version = deps.getDeviceFileRulesVersion?.();
    if (!store || cached(store, version)) return false;
    return ops().hasNewlyIncludedFiles(selection(store, version));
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

  function preparePull(session: Session, progress = deps.onProgress): OpenPull {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    return () => {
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
  }
  return { journal, hasNewlyIncludedFiles, preparePull };
}

function limit(value: number, fallback: number) {
  return Number.isFinite(value) && value >= 1 ? Math.min(0xffffffff, Math.floor(value)) : fallback;
}
