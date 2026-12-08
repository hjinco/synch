import type { OpenPush, PushWork } from "../wasm/operation-ports";
import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { PushBlobRetryCache } from "../content-storage/retry-cache";
import type { Operations } from "../wasm/bindings.js";
import type { LocalFileStat } from "../entries";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { FILE_CHUNK_BYTES, hashNativeFile } from "../content/native-files";
import type { SyncDiagnostics } from "../diagnostics/types";
import { FileTransferLog, type FileSyncCallbacks } from "../diagnostics/file-transfer";
import { SyncBlobUploadError, type SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncEntryTables, SyncStore } from "../store/ports";
import type { SyncVaultFile, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";
import { ensureParentDirectories } from "../vault/vault-writer";
import { SyncRealtimeError, type SyncRealtimeSession } from "../realtime-contracts";
import { stateStore, syncStateCoordinator } from "../state/coordination";
import { mutationIO } from "../state/mutation-io";
import { foldVaultPath } from "../vault/path-aliases";
import { hostTimers } from "@synch/sync-transport/platform";
import type { PushIO, UploadHost } from "../wasm/push-ports";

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

/** Rust reads and writes entries through the tables. */
export type SyncPushStore = SyncEntryTables & Pick<SyncStore, "getCursor" | "setCursor" | "deferredFiles">;

interface Run extends PushDeps {
  store: SyncPushStore;
  vaultId: string;
  crypto: SyncCryptoContext;
  session: Pick<SyncRealtimeSession, "commitMutations">;
  blobRetryCache: PushBlobRetryCache;
  assertUploadAllowed(path: string): void;
}

/** Primitives Rust uses to read, verify, encrypt and upload one file. */
function uploadHost(deps: Run): UploadHost {
  const { contentRuntime: runtime, fileReader, vaultId, crypto } = deps;
  const native = async (size: number) => {
    const host = await runtime.nativeReader(size);
    if (!host) throw new Error("Native file access is unavailable.");
    return host;
  };
  return {
    reserve: bytes => runtime.reserve(bytes),
    chunked: async size => await runtime.nativeReader(size) ? FILE_CHUNK_BYTES : null,
    read: path => fileReader.readBytes(path),
    hash: bytes => runtime.hashAndReturnBytes(bytes),
    hashStream: async (path, size) => hashNativeFile(await native(size), path, size),
    sealStream: async (path, size, blobId) => crypto.encryptFile(await native(size), path, size, { blobId }),
    transfer: (path, size) => new FileTransferLog(deps.diagnostics, "upload", path, size ?? null),
    async upload(blobId, path, bytes, transfer) {
      const beforeRequest = () => deps.assertUploadAllowed(path);
      try {
        beforeRequest();
        await deps.blobClient.uploadBlob(vaultId, blobId, bytes, transfer, beforeRequest);
        return "ready";
      } catch (error) {
        if (!(error instanceof SyncBlobUploadError) || error.status !== 413) throw error;
        return error.code === "quota_exceeded" ? "quota" : "tooLarge";
      }
    },
    retained: (blobId, encryptedMetadata) => deps.blobRetryCache.get({ blobId, encryptedMetadata }, vaultId),
    retainBlob: (blobId, encryptedMetadata, bytes) => deps.blobRetryCache.put({ blobId, encryptedMetadata }, vaultId, bytes),
  };
}

function createPushIO(deps: Run): PushIO {
  const { store, session, fileReader } = deps;
  const writer = () => {
    if (!deps.conflictFileWriter) throw new Error("Conflict file writer is not configured.");
    return deps.conflictFileWriter;
  };
  const timers = hostTimers();
  let cancelTimer: (() => void) | undefined;
  return {
    writer: mutationIO(() => deps.crypto),
    vaultId: deps.vaultId, tables: store, owners: stateStore(store), cipher: () => deps.crypto.share(),
    uploads: uploadHost(deps),
    checkHidden: !!fileReader.isExcludedPath,
    device: path => !!deps.isDeviceFileExcluded?.(path),
    excluded: async path => !!await deps.isExcludedAlias?.(path),
    hidden: async path => !!await fileReader.isExcludedPath?.(path),
    same: async (a, b) => !!await fileReader.areSameFilePaths?.(a, b),
    started: (operation, path) => deps.onFileSyncStarted?.({ operation, path }),
    failed: (operation, path, reason) => deps.onFileSyncFailed?.({ operation, path, reason }),
    completed: (operation, path, revision) => deps.onFileSyncCompleted?.({ operation, path, revision }),
    stat: async path => await fileReader.statFile?.(path) ?? null,
    fileSize: async path => fileReader.getFileSize ? await fileReader.getFileSize(path) : null,
    memoryWaiting: () => deps.contentRuntime.hasWaitingReservations,
    timer: ms => new Promise(resolve => {
      const timer = timers.setTimeout(resolve, ms);
      cancelTimer = () => { timers.clearTimeout(timer); resolve(); };
    }),
    cancel() { cancelTimer?.(); cancelTimer = undefined; },
    checkpoint: cursor => store.setCursor(cursor),
    stalled: () => new PushNoProgressError(),
    lookupMarkers: async ids => await store.deferredFiles?.getMany(ids) ?? ids.map(() => undefined),
    present: async path => (await deps.lookupFile?.(path))?.path ?? null,
    aliases: !!fileReader.areSameFilePaths,
    fold: foldVaultPath,
    allowed: path => deps.assertUploadAllowed(path),
    send: async payload => (await session.commitMutations(payload)).results,
    forget: id => deps.blobRetryCache.delete(id),
    rejection: (code, message) => new SyncRealtimeError(code, message),
    exists: path => writer().exists(path),
    async writeCopy(from, to) {
      const bytes = await fileReader.readBytes(from);
      await ensureParentDirectories(writer(), to);
      await writer().writeBinary(to, bytes);
    },
    now: () => (deps.now ?? Date.now)(),
    conflict(entryId, op, originalPath, conflictPath) {
      deps.onConflict?.({ entryId, op, originalPath, conflictPath });
    },
  };
}

export interface PushDeps extends FileSyncCallbacks, SyncContentRuntimeDeps {
  diagnostics?: SyncDiagnostics;
  blobClient: Pick<SyncBlobClient, "uploadBlob">;
  fileReader: LocalFileReader;
  conflictFileWriter?: ConflictFileWriter;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: (path: string) => boolean | Promise<boolean>;
  onConflict?: (event: PushConflictEvent) => void;
  now?: () => number;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => SyncPushStore | null;
  getRemoteVaultKey: () => Uint8Array;
  getDeviceFileRulesVersion?: () => number;
  lookupFile?: (path: string) => Promise<SyncVaultFile | null>;
  prepareConcurrency?: number;
  onProgress?: (progress: SyncOperationProgress) => Promise<void>;
  onBlockedSyncFilesChange?: () => void;
}

export function bindPush(ops: () => Operations, deps: PushDeps) {
  const blobRetryCache = new PushBlobRetryCache(deps.contentRuntime);

  function preparePush(
    session: Pick<SyncRealtimeSession, "commitMutations" | "maxFileSizeBytes">,
    onProgress = deps.onProgress ?? (async (_progress: SyncOperationProgress) => {}),
  ): PushWork {
    const store = deps.getSyncStore();
    if (!store) {
      throw new Error("Sync store is not initialized.");
    }

    let crypto: SyncCryptoContext | undefined;
    const open: OpenPush = async () => {
      if (deps.getSyncStore() !== store) throw new Error("Sync store changed during push.");
      const rules = captureDeviceFileRulesVersion(() => deps.getDeviceFileRulesVersion?.());
      const assertUploadAllowed = (path: string) => {
        rules.assertCurrent();
        if (deps.isDeviceFileExcluded?.(path)) throw new DeviceFileRulesChangedError();
      };
      const token = await deps.getSyncToken();
      const cursor = await store.getCursor();
      crypto = createSyncCryptoContext(deps.getRemoteVaultKey());
      return [cursor, createPushIO({
        ...deps, store, session, assertUploadAllowed, crypto, vaultId: token.vaultId, blobRetryCache,
      })];
    };
    const finish = async (blocked?: boolean) => {
      crypto?.dispose();
      if (blocked) deps.onBlockedSyncFilesChange?.();
    };
    const report = (progress: Omit<SyncOperationProgress, "direction">) => onProgress({ direction: "push", ...progress });
    return { open, finish, report, limit: session.maxFileSizeBytes, concurrency: deps.prepareConcurrency };
  }

  async function listBlockedSyncFiles() {
    const store = deps.getSyncStore();
    if (!store) return [];
    const crypto = createSyncCryptoContext(deps.getRemoteVaultKey());
    try {
      return await ops().listBlockedFiles(store, crypto.share());
    } finally {
      crypto.dispose();
    }
  }

  async function unblockFileSizeBlockedMutations(maxFileSizeBytes: number): Promise<number> {
    const store = deps.getSyncStore();
    if (!store) throw new Error("Sync store is not initialized.");
    return ops().unblockUploads(syncStateCoordinator(store), stateStore(store), store, maxFileSizeBytes);
  }
  return { preparePush, listBlockedSyncFiles, unblockFileSizeBlockedMutations };
}

class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}
