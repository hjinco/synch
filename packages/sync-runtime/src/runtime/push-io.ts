import type { RuntimeIO } from "../wasm/operation-ports";
import type { PushSummary } from "../wasm/push-ports";
import { unsigned } from "../wasm/values";
import { createSyncCryptoContext } from "../crypto/crypto";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import { SyncWorkProgress } from "../diagnostics/work-progress";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { PushBlobRetryCache } from "../content-storage/retry-cache";
import type { PushPendingMutationsOptions, PushPendingMutationsResult } from "../scheduler/contracts";
import type { Operations } from "../wasm/bindings.js";
import type { LocalFileStat, SyncedEntryMetadata } from "../entries";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import { reserveContentUpload, type UploadDeps } from "../content-storage/stage";
import type { SyncCryptoContext } from "../crypto/crypto";
import type { SyncStore } from "../store/ports";
import type { PendingMutationRow } from "../store/records";
import type { SyncVaultFile, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";

import { writeConflictCopy } from "../conflict/conflict-file";
import { metadataContextFromPendingMutation } from "../crypto/mutation-metadata";
import type { FileSyncCallbacks } from "../diagnostics/file-transfer";
import { SyncRealtimeError, type CommitMutationBatchResult, type SyncRealtimeSession } from "../remote/realtime/protocol";
import { stateStore, syncStateCoordinator } from "../state/coordination";
import { mutationIO } from "../state/mutation-io";
import { wasmPath } from "../rules/wasm-path";
import { fileSizes } from "../content-storage/sizes";
import { createAliasLookup } from "../vault/path-aliases";
import { hostTimers } from "@synch/sync-transport/platform";
import type { PushIO } from "../wasm/push-ports";

export interface PushMutationDeps extends UploadDeps {
  syncCryptoContext: UploadDeps["syncCryptoContext"] & Pick<SyncCryptoContext, "encryptMetadata" | "decryptMetadata">;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: (path: string) => boolean | Promise<boolean>;
  fileReader: LocalFileReader;
  conflictFileWriter?: ConflictFileWriter;
  onConflict?: (event: PushConflictEvent) => void;
  now?: () => number;
}

interface LocalFileReader extends SyncVaultPathExclusions, SyncVaultPathAliases {
  readBytes(path: string): Promise<Uint8Array>;
  statFile?(path: string): Promise<LocalFileStat | null>;
  /** Optional size-only lookup used to reserve memory before readBytes starts. */
  getFileSize?(path: string): Promise<number>;
}

interface PushConflictEvent {
  entryId: string;
  op: "upsert" | "delete";
  originalPath: string;
  conflictPath: string | null;
}

export type SyncPushStore = Pick<SyncStore,
  "getCursor" | "setCursor" | "deferredFiles" | "getLocalStateByPath" | "listLocalStates" |
  "listRemoteStates" | "listBlockedDirtyEntriesByReason" | "listDirtyEntries" | "readPushEntries" | "commitPushEntries"
> & PushMutationStore;

type PushMutationStore = Pick<SyncStore,
  "getEntryById" | "getEntryByPath" | "getRemoteStateById" | "applyReconcileEntryUpdates" | "getLocalStateById" |
  "clearLocalState" | "clearDirtyEntryByMutationId" | "getDirtyEntryMutation" | "updateDirtyEntry"
>;

interface FileHandle {
  mutation: PendingMutationRow;
  metadata?: SyncedEntryMetadata;
  plaintextBytes?: number | null;
  upload?: Awaited<ReturnType<typeof reserveContentUpload>>;
}

function metadata(file: FileHandle) {
  if (!file.metadata) throw new Error("Missing authenticated push metadata");
  return file.metadata;
}

type Rejected = Extract<CommitMutationBatchResult, { status: "rejected" }>;

// Do not coerce network values. In particular, string revisions must never
// authorize clearing a pending mutation or creating a conflict copy.
function revision(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function replyHeader(result: CommitMutationBatchResult & { details?: Partial<Rejected> }) {
  const { mutationId, entryId, status } = result;
  return result.status === "accepted"
    ? { mutationId, entryId, status, revision: revision(result.revision), cursor: revision(result.cursor) }
    : { mutationId, entryId, status, code: result.code,
      expected: revision(result.expectedBaseRevision ?? result.details?.expectedBaseRevision),
      received: revision(result.receivedBaseRevision ?? result.details?.receivedBaseRevision) };
}

interface Run extends PushMutationDeps, FileSyncCallbacks {
  store: SyncPushStore;
  vaultId: string;
  session: Pick<SyncRealtimeSession, "commitMutations" | "maxFileSizeBytes">;
  deleteVerification?: { lookupFile(path: string): Promise<SyncVaultFile | null>; reconcile(): Promise<unknown> };
  progress: SyncWorkProgress;
  onProgress: (progress: ReturnType<SyncWorkProgress["snapshot"]>) => Promise<void>;
  shouldYield(): boolean;
  assertUploadAllowed(path: string): void;
  stalled(): Error;
}

function event(file: FileHandle) {
  return { operation: file.mutation.op, path: file.metadata?.path ?? "<unavailable>" };
}

function createPushIO(deps: Run): PushIO<FileHandle> {
  const { store, session, progress, fileReader } = deps;
  const timers = hostTimers();
  let cancelTimer: (() => void) | undefined;
  let replies: CommitMutationBatchResult[] = [];
  let aliasFor: ReturnType<typeof createAliasLookup>;
  return {
    writer: mutationIO(() => deps.syncCryptoContext),
    vaultId: deps.vaultId, store, owners: stateStore(store), crypto: deps.syncCryptoContext,
    checkHidden: !!fileReader.isExcludedPath,
    device: path => !!deps.isDeviceFileExcluded?.(path),
    excluded: async path => !!await deps.isExcludedAlias?.(path),
    hidden: async path => !!await fileReader.isExcludedPath?.(path),
    same: async (a, b) => !!await fileReader.areSameFilePaths?.(a, b),
    async open(file) {
      const { mutation } = file;
      progress.register([mutation.mutationId]);
      file.metadata = await deps.syncCryptoContext.decryptMetadata(
        mutation.encryptedMetadata, metadataContextFromPendingMutation(mutation),
      );
      deps.onFileSyncStarted?.(event(file));
      wasmPath(file.metadata.path);
      return file.metadata;
    },
    async size(file) {
      const { path } = metadata(file);
      const stat = await fileReader.statFile?.(path);
      file.plaintextBytes = stat?.size ?? (fileReader.getFileSize
        ? await fileReader.getFileSize(path) : (await store.getEntryById(file.mutation.entryId))?.localSize ?? null);
      return stat ? [stat, fileSizes(stat.size).storedBytes] : null;
    },
    async reserve(file) {
      const { blobId, hash, encryptedMetadata } = file.mutation;
      if (!blobId || !hash) throw new Error("Missing upload identity");
      file.upload = await reserveContentUpload(deps, {
        vaultId: deps.vaultId, blobId, encryptedMetadata, path: metadata(file).path, plaintextBytes: file.plaintextBytes ?? null,
        expectedHash: hash, maxStoredBytes: session.maxFileSizeBytes,
      });
      return file.upload;
    },
    release(file) {
      file.upload?.release();
      delete file.upload;
    },
    interrupted: () => deps.shouldYield(),
    memoryWaiting: () => deps.contentRuntime.hasWaitingReservations,
    timer: ms => new Promise(resolve => {
      const timer = timers.setTimeout(resolve, ms);
      cancelTimer = () => { timers.clearTimeout(timer); resolve(); };
    }),
    cancel() { cancelTimer?.(); cancelTimer = undefined; },
    checkpoint: cursor => store.setCursor(cursor),
    stalled: () => deps.stalled(),
    progress: () => deps.onProgress(progress.snapshot()),
    deferred: async id => !!await store.deferredFiles?.get(id),
    async pending(id) {
      const mutation = await store.getDirtyEntryMutation(id);
      return mutation ? { mutation } : null;
    },
    async page(ids, limit) {
      const rows = await store.listDirtyEntries(limit, new Set(ids));
      const markers = rows.length ? await store.deferredFiles?.getMany(rows.map(row => row.entryId)) : [];
      return { files: rows.map(mutation => ({ mutation })), deferred: markers?.flatMap(row => row ? [row.entryId] : []) ?? [] };
    },
    reconcile: async () => { await deps.deleteVerification?.reconcile(); },
    failed(file, reason) { deps.onFileSyncFailed?.({ ...event(file), reason }); },
    complete(file, revision) {
      progress.complete([file.mutation.mutationId]);
      if (revision !== null) deps.onFileSyncCompleted?.({ ...event(file), revision });
    },
    async startCommit(files) {
      const transfers = await Promise.allSettled(files.flatMap(file => file.upload ? [file.upload.transfer.start("commit")] : []));
      for (const result of transfers) if (result.status === "rejected") throw result.reason;
      aliasFor = createAliasLookup(fileReader, async () =>
        (await store.listLocalStates()).flatMap(local => local.path && !local.deleted ? [local.path] : []));
    },
    async lookup(path) {
      const present = await deps.deleteVerification?.lookupFile(path);
      if (!present) return { present: false, owner: null };
      let owner = await store.getLocalStateByPath(present.path);
      if (!owner) {
        const alias = await aliasFor(present.path);
        if (alias) owner = await store.getLocalStateByPath(alias);
      }
      return { present: true, owner };
    },
    authorize(files) {
      for (const file of files) deps.assertUploadAllowed(metadata(file).path);
      return files.map(({ mutation }) => {
        const { mutationId, entryId, op, baseRevision, blobId, encryptedMetadata } = mutation;
        return { mutationId, entryId, op, baseRevision, blobId, encryptedMetadata };
      });
    },
    async send(payload) {
      const reply = await session.commitMutations(payload);
      replies = reply.results;
      return replies.map(replyHeader);
    },
    forget: id => deps.blobRetryCache.delete(id),
    endTransfer(file, accepted) { file.upload?.transfer.end("commit", accepted); },
    mergeBase: (file, at) => file.upload?.mergeBase(file.mutation.entryId, at) ?? null,
    rejected(index) {
      const result = replies[index];
      return result.status === "rejected"
        ? new SyncRealtimeError(result.code, result.message) : new Error("Invalid push repair");
    },
    async copy(path) {
      if (!deps.conflictFileWriter) throw new Error("Conflict file writer is not configured.");
      return writeConflictCopy(deps.conflictFileWriter, path, await fileReader.readBytes(path), deps.now);
    },
    conflict(entryId, op, originalPath, conflictPath) {
      deps.onConflict?.({ entryId, op, originalPath, conflictPath });
    },
  };
}

export interface PushDeps extends FileSyncCallbacks, Pick<PushMutationDeps,
  "contentRuntime" | "diagnostics" | "fileReader" | "conflictFileWriter" | "blobClient" |
  "isDeviceFileExcluded" | "isExcludedAlias" | "onConflict" | "now"
> {
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPushStore | null;
  getRemoteVaultKey: () => Uint8Array;
  getDeviceFileRulesVersion?: () => number;
  deleteVerification?: {
    lookupFile: (path: string) => Promise<SyncVaultFile | null>;
    reconcile(): Promise<unknown>;
  };
  prepareConcurrency?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onBlockedSyncFilesChange?: () => void;
}

export function bindPush(ops: () => Operations, host: RuntimeIO, deps: PushDeps) {
  const blobRetryCache = new PushBlobRetryCache(deps.contentRuntime);

  async function pushPendingMutations(
    session: Pick<SyncRealtimeSession, "commitMutations" | "maxFileSizeBytes">,
    onProgress = deps.onProgress ?? (async (_progress: SyncOperationProgress) => {}),
    shouldYield: () => boolean = () => false,
    options: PushPendingMutationsOptions = {},
  ): Promise<PushPendingMutationsResult> {
    const store = deps.getSyncStore();
    if (!store) {
      throw new Error("Sync store is not initialized.");
    }

    const progress = new SyncWorkProgress("push");
    let crypto: SyncCryptoContext | undefined;
    let summary: PushSummary;
    try {
      summary = await ops().pushPending(syncStateCoordinator(store), host, async () => {
        if (deps.getSyncStore() !== store) throw new Error("Sync store changed during push.");
        const rules = captureDeviceFileRulesVersion(() => deps.getDeviceFileRulesVersion?.());
        const assertUploadAllowed = (path: string) => {
          rules.assertCurrent();
          if (deps.isDeviceFileExcluded?.(path)) throw new DeviceFileRulesChangedError();
        };
        await onProgress(progress.snapshot());
        const token = await deps.getSyncToken();
        const cursor = unsigned(await store.getCursor());
        crypto = createSyncCryptoContext(deps.getRemoteVaultKey());
        return [cursor, createPushIO({
          ...deps, store, session, progress, assertUploadAllowed, shouldYield, onProgress,
          syncCryptoContext: crypto, vaultId: token.vaultId, stalled: () => new PushNoProgressError(),
          blobRetryCache,
        })];
      }, BigInt(unsigned(session.maxFileSizeBytes)), [...(options.priorityEntryIds ?? [])], deps.prepareConcurrency);
    } finally {
      crypto?.dispose();
    }
    progress.seal();
    await onProgress(progress.snapshot());
    if (summary.blocked) deps.onBlockedSyncFilesChange?.();
    return summary.result;
  }

  async function listBlockedSyncFiles() {
    const store = deps.getSyncStore();
    if (!store) return [];
    const crypto = createSyncCryptoContext(deps.getRemoteVaultKey());
    try {
      return await ops().listBlockedFiles(store, crypto);
    } finally {
      crypto.dispose();
    }
  }

  async function unblockFileSizeBlockedMutations(maxFileSizeBytes: number): Promise<number> {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    return ops().unblockUploads(syncStateCoordinator(store), stateStore(store), store, BigInt(unsigned(maxFileSizeBytes)));
  }
  return { pushPendingMutations, listBlockedSyncFiles, unblockFileSizeBlockedMutations };
}

class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}
