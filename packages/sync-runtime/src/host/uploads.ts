import { wasmRuntime } from "../wasm";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { hostTimers } from "@synch/sync-transport/platform";
import type { SyncRuntime } from "../bindings.js";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import { PushBlobRetryCache } from "../content-storage/retry-cache";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { hashNativeFile } from "../content/native-files";
import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import { fileEvents, type FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import type { LocalFileStat } from "../entries";
import { SyncRealtimeError, type SyncRealtimeSession } from "../realtime-contracts";
import { SyncBlobUploadError, type SyncBlobClient } from "../remote/transfer/blob-client";
import { captureDeviceFileRulesVersion, DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { checkpoints, entryStore, stateStore, syncStateCoordinator } from "../state/coordination";
import type { SyncEntryTables, SyncStore } from "../store/ports";
import type { PendingMutationRow } from "../store/records";
import { foldVaultPath } from "../vault/path-aliases";
import type { SyncVaultFile, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";
import { ensureParentDirectories } from "../vault/vault-writer";
import { fileContent, pathAccess, transfers } from "./files";
import { mutationIO } from "./local";

type CommitPayload = Pick<PendingMutationRow, "mutationId" | "entryId" | "op" | "baseRevision" | "blobId" | "encryptedMetadata">;
type Operation = PendingMutationRow["op"];
type Transfer = import("../diagnostics/types").TransferLog;

export type UploadHost = ReturnType<typeof uploadHost>;

/** Vault, session and diagnostic primitives for push. Rust holds every file and upload. */
export type PushIO = ReturnType<typeof createPushIO>;

export type StalePushMutation = Pick<PendingMutationRow, "entryId" | "baseRevision">;

export interface PushPendingMutationsResult {
  cursor: number;
  mutationsPushed: number;
  mutationsRequeued: number;
  filesCreatedOrUpdated: number;
  filesDeleted: number;
  conflictsCreated: number;
  shouldPullAfterPush: boolean;
  hasMore: boolean;
  staleMutations?: StalePushMutation[];
  stopReason?: "storage_quota_exceeded";
}

export type OpenPush = () => Promise<[number, PushIO]>;

export interface PushWork {
  /** The server's maximum stored file size. Rust rejects values a JavaScript number cannot hold exactly. */
  limit: number;
  concurrency?: number;
  open: OpenPush;
  finish(blocked?: boolean): Promise<void>;
  /** Push progress. Rust seals it after a successful push. */
  report(progress: Omit<SyncOperationProgress, "direction">): Promise<void>;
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
function uploadHost(deps: Run) {
  const { contentRuntime: runtime, fileReader, vaultId, crypto } = deps;
  const native = async (size: number) => {
    const host = await runtime.nativeReader(size);
    if (!host) throw new Error("Native file access is unavailable.");
    return host;
  };
  return {
    ...transfers(runtime, deps.diagnostics, "upload"),
    chunked: async (size: number) => await runtime.nativeReader(size) ? wasmRuntime().fileChunkBytes() : null,
    ...fileContent(runtime, fileReader),
    hashStream: async (path: string, size: number) => hashNativeFile(await native(size), path, size),
    sealStream: async (path: string, size: number, blobId: string) => crypto.encryptFile(await native(size), path, size, { blobId }),
    async upload(blobId: string, path: string, bytes: Uint8Array, transfer: Transfer) {
      const beforeRequest = () => deps.assertUploadAllowed(path);
      try {
        beforeRequest();
        await deps.blobClient.uploadBlob(vaultId, blobId, bytes, transfer, beforeRequest);
      } catch (error) {
        if (error instanceof SyncBlobUploadError) return error;
        throw error;
      }
    },
    retained: (blobId: string, encryptedMetadata: string) => deps.blobRetryCache.get({ blobId, encryptedMetadata }, vaultId),
    retainBlob: (blobId: string, encryptedMetadata: string, bytes: Uint8Array) => deps.blobRetryCache.put({ blobId, encryptedMetadata }, vaultId, bytes),
  };
}

function createPushIO(deps: Run) {
  const { store, session, fileReader } = deps;
  const writer = () => {
    if (!deps.conflictFileWriter) throw new Error("Conflict file writer is not configured.");
    return deps.conflictFileWriter;
  };
  const timers = hostTimers();
  let cancelTimer: (() => void) | undefined;
  return {
    writer: mutationIO(() => deps.crypto),
    vaultId: deps.vaultId, ...entryStore(store), cipher: () => deps.crypto.share(),
    uploads: uploadHost(deps),
    checkHidden: !!fileReader.isExcludedPath,
    device: (path: string) => !!deps.isDeviceFileExcluded?.(path),
    excluded: async (path: string) => !!await deps.isExcludedAlias?.(path),
    ...pathAccess(fileReader),
    ...fileEvents(deps),
    stat: async (path: string) => await fileReader.statFile?.(path) ?? null,
    fileSize: async (path: string) => fileReader.getFileSize ? await fileReader.getFileSize(path) : null,
    memoryWaiting: () => deps.contentRuntime.hasWaitingReservations,
    timer: (ms: number) => new Promise<void>(resolve => {
      const timer = timers.setTimeout(resolve, ms);
      cancelTimer = () => { timers.clearTimeout(timer); resolve(); };
    }),
    cancel() { cancelTimer?.(); cancelTimer = undefined; },
    ...checkpoints(store),
    stalled: () => new PushNoProgressError(),
    present: async (path: string) => (await deps.lookupFile?.(path))?.path ?? null,
    aliases: !!fileReader.areSameFilePaths,
    fold: foldVaultPath,
    allowed: deps.assertUploadAllowed,
    send: async (payload: CommitPayload[]) => (await session.commitMutations(payload)).results,
    forget: (id: string) => deps.blobRetryCache.delete(id),
    rejection: (code: string, message: string) => new SyncRealtimeError(code, message),
    exists: (path: string) => writer().exists(path),
    async writeCopy(from: string, to: string) {
      const bytes = await fileReader.readBytes(from);
      await ensureParentDirectories(writer(), to);
      await writer().writeBinary(to, bytes);
    },
    now: () => (deps.now ?? Date.now)(),
    conflict(entryId: string, op: Operation, originalPath: string, conflictPath: string | null) {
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

export function bindPush(ops: () => SyncRuntime, deps: PushDeps) {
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
