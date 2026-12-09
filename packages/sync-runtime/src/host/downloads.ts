import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { Operations, PullContent } from "../bindings.js";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import {
  LocalFilesChangedError, PullLocalSnapshotChangedError, RecoveryPendingDependenciesError, SyncStateChangedError,
} from "../errors";
import type { ListEntryStatesRequest, ListEntryStatesResponse, PullConflictEvent, PullRollbackEvent, RemoteEntryState } from "../pull-contracts";
import { SyncRealtimeError, type SyncRealtimeSession } from "../realtime-contracts";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import { captureDeviceFileRulesVersion } from "../rules/device-file-rules-version";
import type { SyncConflictPolicy } from "../rules/types";
import { checkpoints } from "../state/coordination";
import type { SyncCursorStore, SyncEntryTables, SyncStore } from "../store/ports";
import type { DeferredSyncFile, SyncEntryRow } from "../store/records";
import type { SyncEventGateLike } from "../vault/event-gate";
import {
  assertWritableVaultPath,
  writeVaultBinary
} from "../vault/vault-writer";
import { wasmRuntime } from "../wasm";
import { pathAccess, vaultContent, vaultWrites } from "./files";
import type { RecoveryDeps, RecoveryStore } from "./journal";
import { WriteRecovery } from "./journal";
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

export interface Download {
  state: RemoteEntryState & { blobId: string };
  finalPath: string;
  hash: string;
  existing: SyncEntryRow | null;
  cacheBase: boolean;
  content: "adopt" | "download";
}

type FileEvent = { operation: "upsert" | "delete"; path: string; revision: number };

export interface ApplyIO {
  /** Rust reads and writes entry records here directly. */
  readonly tables: SyncEntryTables;
  hidden(path: string): Promise<boolean>;
  remove(path: string): Promise<boolean>;
  moveFile(from: string, to: string): Promise<void>;
  /** Throws when the host must never modify `path`. */
  writable(path: string): void;
  onlyChild(path: string): Promise<boolean>;
  /** Changes the spelling of one existing path in place. */
  respell(from: string, to: string): Promise<void>;
  /** A fresh handle each call. Rust takes ownership of it. */
  content(): import("../bindings.js").PullContent;
  /** The window slot whose content Rust writes through this port. */
  readonly slot: number;
  writeCopy(path: string, bytes: Uint8Array): Promise<void>;
  writeFile(path: string, bytes: Uint8Array, transfer: Transfer): Promise<void>;
  /** Journal and vault primitives Rust uses to install files safely. */
  recovery(): import("./journal").RecoveryHost;
  suppress(paths: string[]): () => void;
  check(): void;
  started(file: FileEvent): void;
  completed(file: FileEvent): void;
  conflict(event: PullConflictEvent): void;
  failed(file: FileEvent): void;
  changed(paths: string[]): Error;
  invalidate(): void;
  cleanup(id: string): Promise<void>;
  queued(): void;
}

export interface SelectionIO {
  readonly tables: SyncEntryTables;
  readonly version: number | undefined;
  markers(): Promise<DeferredSyncFile[]>;
  /** A promise checks storage aliases that can change independently of the rules. */
  excluded(path: string): boolean | Promise<boolean>;
}

type Reservation = import("../content/content-runtime").ContentReservation;
type Transfer = import("../diagnostics/types").TransferLog;

/** Primitives for pull content. Rust decides what to read, verify, cache and merge. */
export interface ContentHost extends ReturnType<typeof vaultContent> {
  reserve(bytes: number): Promise<Reservation>;
  transfer(path: string, size: number | undefined): Transfer;
  download(blobId: string, transfer: Transfer): Promise<Uint8Array>;
  /** Throws when the device file selection changed. */
  check(): void;
  readonly atomicWrites: boolean;
  snapshotChanged(path: string): Error;
}

export interface PullIO extends SelectionIO, ReturnType<typeof checkpoints>, ReturnType<typeof pathAccess> {
  cursor(): Promise<number>;
  saveMarkers(files: DeferredSyncFile[]): Promise<void>;
  removeMarkers(ids: string[]): Promise<void>;
  journal(): import("./journal").Journal;
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("../bindings.js").SyncCipher;
  authorize(): Promise<void>;
  list(request: ListEntryStatesRequest): Promise<ListEntryStatesResponse>;
  progress(value: { totalKnown: boolean; completedEntries: number; totalEntries: number }): Promise<void>;
  behind(): Error;
  waiting(ids: string[]): Error;
  check(): void;
  changed(): void;
  rollback(event: PullRollbackEvent): void;
  allowed(path: string, deleted: boolean): boolean;
  managed(path: string): boolean;
  exists(path: string): Promise<boolean>;
  /** Milliseconds since the epoch. Rust names conflict copies in the host's local time. */
  now(): number;
  changedPaths(error: unknown): readonly string[];
  retry(error: unknown): boolean;
  stale(): Error;
  observePath(slot: number, path: string): import("./local").EventIO;
  queued(): void;
  /** A fresh handle each call. Rust takes ownership of it. */
  content(): import("../bindings.js").PullContent;
  policy(): string;
  failed(error: unknown, files: FileEvent[]): void;
  application(slot: number): ApplyIO;
}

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
function contentHost(deps: PullDeps, store: SyncPullStore, vaultId: () => string, check: () => void): ContentHost {
  const vault = deps.vaultAdapter;
  const runtime = deps.contentRuntime;
  return {
    reserve: bytes => runtime.reserve(bytes),
    ...vaultContent(runtime, vault, store),
    transfer: (path, size) => new FileTransferLog(deps.diagnostics, "download", path, size ?? null),
    download: (blobId, transfer) => deps.blobClient.downloadBlob(vaultId(), blobId, transfer, check),
    check,
    atomicWrites: !!vault.atomicWrites,
    snapshotChanged: path => new PullLocalSnapshotChangedError(path),
  };
}

function createPullIO(
  deps: PullDeps, store: SyncPullStore, session: Pick<SyncRealtimeSession, "listEntryStates">,
  recovery: WriteRecovery, selection: SelectionIO, check: () => void, progress: PullDeps["onProgress"],
): PullIO {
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
    observePath: (slot, path) => eventIO(events, store, null, async () => (await content().diskHash(slot, path)) ?? null),
    queued: () => deps.onLocalMutationQueued?.(),
    changedPaths: error => error instanceof LocalFilesChangedError ? error.paths : [],
    cursor: () => store.getCursor(),
    ...checkpoints(store),
    saveMarkers: async files => { await store.deferredFiles?.put(files); },
    removeMarkers: async ids => { await store.deferredFiles?.remove(ids); },
    journal: () => recovery.journal(store),
    cipher,
    authorize: async () => { vaultId = (await deps.getSyncToken()).vaultId; },
    list: request => session.listEntryStates(request),
    progress: async value => { await progress?.({ direction: "pull", ...value }); },
    behind: () => new SyncRealtimeError("cursor_ahead_of_server", "Recovery snapshot is behind this device's sync history."),
    waiting: ids => new RecoveryPendingDependenciesError(ids),
    changed: () => deps.onRemoteStatesChange?.(),
    rollback: event => deps.onRollbackDetected?.(event),
    ...pathAccess(vault),
    allowed: (path, deleted) => deps.shouldApplyRemotePath?.(path, deleted) !== false,
    managed: path => !!deps.shouldUseLatestRemoteVersion?.(path),
    exists: path => vault.exists(path),
    now: () => (deps.now ?? Date.now)(),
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
  const recovery = new WriteRecovery(deps);

  function journal() {
    const store = deps.getSyncStore();
    return store ? recovery.journal(store) : undefined;
  }

  async function hasNewlyIncludedFiles() {
    const store = deps.getSyncStore();
    if (!store) return false;
    return ops().hasNewlyIncludedFiles(selection(store, deps.getDeviceFileRulesVersion?.()));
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
  return { journal, hasNewlyIncludedFiles, preparePull };
}

/** Vault and journal writes. Rust holds the content and decides each write. */
export function pullWriteIO(
  deps: PullDeps, store: SyncPullStore, recovery: WriteRecovery,
  content: () => PullContent, slot: number, check: () => void,
): ApplyIO {
  const vault = deps.vaultAdapter;
  const writes = vaultWrites(vault, deps.eventGate);
  return {
    tables: store,
    content,
    slot,
    hidden: pathAccess(vault).hidden,
    remove: writes.remove,
    moveFile: writes.rename,
    writable: path => assertWritableVaultPath(vault, path),
    onlyChild: async path => !!await vault.isOnlyChild?.(path),
    async respell(from, to) {
      assertWritableVaultPath(vault, from);
      assertWritableVaultPath(vault, to);
      await vault.rename(from, to);
    },
    writeCopy: (path, bytes) => writeVaultBinary(vault, path, bytes),
    writeFile: (path, bytes, transfer) => transfer.run("write", () => writes.write(path, bytes)),
    recovery: () => recovery.host(store),
    suppress: writes.suppress,
    check,
    started: ({ operation, path }) => deps.onFileSyncStarted?.({ operation, path }),
    completed: file => deps.onFileSyncCompleted?.(file),
    conflict: event => deps.onConflict?.(event),
    failed: ({ operation, path }) => deps.onFileSyncFailed?.({ operation, path, reason: "apply_failed" }),
    changed: paths => new LocalFilesChangedError(paths),
    invalidate: () => recovery.invalidate(store),
    cleanup: id => store.textMerges.remove(id),
    queued: () => deps.onLocalMutationQueued?.(),
  };
}
