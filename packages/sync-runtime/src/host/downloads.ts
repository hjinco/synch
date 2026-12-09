import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { PullContent } from "../bindings.js";
import { fileEvents, type FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import {
  LocalFilesChangedError, PullLocalSnapshotChangedError, RecoveryPendingDependenciesError, SyncStateChangedError,
} from "../errors";
import type { ListEntryStatesRequest, PullConflictEvent, PullRollbackEvent } from "../pull-contracts";
import { SyncRealtimeError, type SyncRealtimeSession } from "../realtime-contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import { captureDeviceFileRulesVersion } from "../rules/device-file-rules-version";
import type { SyncConflictPolicy } from "../rules/types";
import { checkpoints } from "../state/coordination";
import type { SyncCursorStore, SyncEntryTables, SyncStore } from "../store/ports";
import type { DeferredSyncFile } from "../store/records";
import type { SyncEventGateLike } from "../vault/event-gate";
import { assertWritableVaultPath, writeVaultBinary } from "../vault/vault-writer";
import { wasmRuntime } from "../wasm";
import { pathAccess, transfers, vaultContent, vaultWrites } from "./files";
import { WriteRecovery, type RecoveryDeps, type RecoveryStore } from "./journal";
import { operationKeys } from "./keys";
import { eventIO } from "./local";

export type OpenPull = () => [PullIO, PullOptions];

export interface PullOnceResult {
  cursor: number;
  entriesApplied: number;
  filesWritten: number;
  filesDeleted: number;
  conflictsCreated: number;
}

export interface PullOptions {
  atomicWrites: boolean;
  selection: boolean;
  checkExclusions: boolean;
  /** Rust defaults, floors and bounds these host settings. */
  concurrency?: number;
  windowSize?: number;
}

type FileEvent = { operation: "upsert" | "delete"; path: string; revision: number };

export interface SelectionIO {
  readonly tables: SyncEntryTables;
  readonly version: number | undefined;
  markers(): Promise<DeferredSyncFile[]>;
  /** A promise checks storage aliases that can change independently of the rules. */
  excluded(path: string): boolean | Promise<boolean>;
}

type Transfer = import("../diagnostics/types").TransferLog;

export type ContentHost = ReturnType<typeof contentHost>;

export type PullIO = ReturnType<typeof createPullIO>;

export interface PullDeps extends RecoveryDeps, FileSyncCallbacks {
  diagnostics?: SyncDiagnostics;
  getConflictPolicy?: () => SyncConflictPolicy;
  eventGate?: SyncEventGateLike;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  shouldUseLatestRemoteVersion?: (path: string) => boolean;
  prepareConcurrency?: number;
  onRollbackDetected?: (event: PullRollbackEvent) => void;
  now?: () => number;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPullStore | null;
  getDeviceFileRulesVersion?: () => number | undefined;
  applyWindowSize?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onRemoteStatesChange?: () => void;
}

/** Rust reads and writes entry records through the tables. Pull also needs the cursor, blobs and journals. */
export interface SyncPullStore extends RecoveryStore, SyncCursorStore, Pick<SyncStore, "deferredFiles"> {}

/** Primitives Rust uses to read, verify, cache and merge pulled content. */
function contentHost(deps: PullDeps, store: SyncPullStore, vaultId: () => string, check: () => void) {
  const vault = deps.vaultAdapter;
  const runtime = deps.contentRuntime;
  return {
    ...transfers(runtime, deps.diagnostics, "download"),
    ...vaultContent(runtime, vault, store),
    download: (blobId: string, transfer: Transfer) => deps.blobClient.downloadBlob(vaultId(), blobId, transfer, check),
    check,
    atomicWrites: !!vault.atomicWrites,
    snapshotChanged: (path: string) => new PullLocalSnapshotChangedError(path),
  };
}

function createPullIO(
  deps: PullDeps, store: SyncPullStore, session: Pick<SyncRealtimeSession, "listEntryStates">,
  recovery: WriteRecovery, selection: SelectionIO, check: () => void, progress: PullDeps["onProgress"],
) {
  const vault = deps.vaultAdapter;
  let vaultId: string | undefined;
  const { cipher } = operationKeys(() => deps.getRemoteVaultKey());
  let pulled: PullContent | undefined;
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
    observePath: (slot: number, path: string) => eventIO(events, store, null, async () => (await content().diskHash(slot, path)) ?? null),
    queued: () => deps.onLocalMutationQueued?.(),
    changedPaths: (error: unknown) => error instanceof LocalFilesChangedError ? error.paths : [],
    cursor: () => store.getCursor(),
    ...checkpoints(store),
    saveMarkers: async (files: DeferredSyncFile[]) => { await store.deferredFiles?.put(files); },
    removeMarkers: async (ids: string[]) => { await store.deferredFiles?.remove(ids); },
    journal: () => recovery.journal(store),
    cipher,
    authorize: async () => { vaultId = (await deps.getSyncToken()).vaultId; },
    list: (request: ListEntryStatesRequest) => session.listEntryStates(request),
    progress: async (value: Omit<SyncOperationProgress, "direction">) => { await progress?.({ direction: "pull", ...value }); },
    behind: () => new SyncRealtimeError("cursor_ahead_of_server", "Recovery snapshot is behind this device's sync history."),
    waiting: (ids: string[]) => new RecoveryPendingDependenciesError(ids),
    changed: () => deps.onRemoteStatesChange?.(),
    rollback: (event: PullRollbackEvent) => deps.onRollbackDetected?.(event),
    ...pathAccess(vault),
    allowed: (path: string, deleted: boolean) => deps.shouldApplyRemotePath?.(path, deleted) !== false,
    managed: (path: string) => !!deps.shouldUseLatestRemoteVersion?.(path),
    exists: host.exists,
    now: () => (deps.now ?? Date.now)(),
    retry: (error: unknown) => error instanceof SyncStateChangedError,
    stale: () => new SyncStateChangedError(),
    policy: () => deps.getConflictPolicy?.() ?? "conflict-copy",
    failed: (error: unknown, files: FileEvent[]) => {
      if (error instanceof LocalFilesChangedError) return;
      for (const { operation, path } of files) deps.onFileSyncFailed?.({ operation, path, reason: "prepare_failed" });
    },
    application: (slot: number) => pullWriteIO(deps, store, recovery, content, slot, check),
  };
}

type Session = Pick<SyncRealtimeSession, "listEntryStates">;

export function bindPull(deps: PullDeps) {
  const recovery = new WriteRecovery(deps);

  function journal() {
    const store = deps.getSyncStore();
    return store ? recovery.journal(store) : undefined;
  }

  function currentSelection() {
    const store = deps.getSyncStore();
    return store ? selection(store, deps.getDeviceFileRulesVersion?.()) : undefined;
  }

  function selection(store: SyncPullStore, version?: number): SelectionIO {
    return {
      tables: store, version,
      markers: async () => await store.deferredFiles?.list() ?? [],
      excluded: path => deps.isDeviceFileExcluded?.(path) ?? false,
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
        checkExclusions: !!deps.vaultAdapter.isExcludedPath,
        concurrency: deps.prepareConcurrency,
        windowSize: deps.applyWindowSize,
      };
      const io = createPullIO(deps, store, session, recovery, selection(store, rules.version),
        rules.assertCurrent, progress);
      return [io, options];
    };
  }
  return { journal, selection: currentSelection, preparePull };
}

/** Vault and journal writes. Rust holds the content and decides each write. */
function pullWriteIO(
  deps: PullDeps, store: SyncPullStore, recovery: WriteRecovery,
  content: () => PullContent, slot: number, check: () => void,
) {
  const vault = deps.vaultAdapter;
  const writes = vaultWrites(vault, deps.eventGate);
  return {
    tables: store,
    content,
    slot,
    hidden: pathAccess(vault).hidden,
    remove: writes.remove,
    moveFile: writes.rename,
    writable: (path: string) => assertWritableVaultPath(vault, path),
    onlyChild: async (path: string) => !!await vault.isOnlyChild?.(path),
    async respell(from: string, to: string) {
      assertWritableVaultPath(vault, from);
      assertWritableVaultPath(vault, to);
      await vault.rename(from, to);
    },
    writeCopy: (path: string, bytes: Uint8Array) => writeVaultBinary(vault, path, bytes),
    writeFile: (path: string, bytes: Uint8Array, transfer: Transfer) => transfer.run("write", () => writes.write(path, bytes)),
    recovery: () => recovery.host(store),
    suppress: writes.suppress,
    check,
    ...fileEvents(deps),
    conflict: (event: PullConflictEvent) => deps.onConflict?.(event),
    changed: (paths: string[]) => new LocalFilesChangedError(paths),
    invalidate: () => recovery.invalidate(store),
    cleanup: (id: string) => store.textMerges.remove(id),
    queued: () => deps.onLocalMutationQueued?.(),
  };
}
