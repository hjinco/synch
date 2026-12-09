import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { hostTimers } from "@synch/sync-transport/platform";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { operationKeys } from "./keys";
import { fileEvents, type FileSyncCallbacks } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { LocalFileStat } from "../entries";
import { SyncRealtimeError, type SyncRealtimeSession } from "../realtime-contracts";
import { SyncBlobUploadError, type SyncBlobClient } from "../remote/transfer/blob-client";
import { DeviceFileRulesChangedError } from "../rules/device-file-rules-version";
import { checkpoints, entryStore } from "../state/coordination";
import type { SyncEntryTables, SyncStore } from "../store/ports";
import type { PendingMutationRow } from "../store/records";
import { foldVaultPath } from "../vault/path-aliases";
import type { SyncVaultFile, SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";
import { ensureParentDirectories } from "../vault/vault-writer";
import { fileContent, pathAccess, transfers } from "./files";
import { mutationIO } from "./local";

type Operation = PendingMutationRow["op"];
type Transfer = import("../diagnostics/types").TransferLog;

export type UploadHost = PushIO["uploads"];

/** Vault, session and diagnostic primitives for push. Rust holds every file and upload. */
export type PushIO = ReturnType<ReturnType<typeof pushHost>["open"]>;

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
  getRemoteVaultKey: () => Uint8Array;
  getDeviceFileRulesVersion?: () => number;
  lookupFile?: (path: string) => Promise<SyncVaultFile | null>;
  prepareConcurrency?: number;
  onBlockedSyncFilesChange?: () => void;
}

export function pushHost(deps: PushDeps) {
  const { fileReader } = deps;
  const writer = () => {
    if (!deps.conflictFileWriter) throw new Error("Conflict file writer is not configured.");
    return deps.conflictFileWriter;
  };
  const timers = hostTimers();
  const files = {
    transfer: transfers(deps.diagnostics, "upload"),
    ...fileContent(deps.contentRuntime, fileReader),
  };
  const common = {
    checkHidden: !!fileReader.isExcludedPath,
    device: (path: string) => !!deps.isDeviceFileExcluded?.(path),
    excluded: async (path: string) => !!await deps.isExcludedAlias?.(path),
    ...pathAccess(fileReader),
    ...fileEvents(deps),
    stat: async (path: string) => await fileReader.statFile?.(path) ?? null,
    fileSize: async (path: string) => fileReader.getFileSize ? await fileReader.getFileSize(path) : null,
    stalled: () => new PushNoProgressError(),
    present: async (path: string) => (await deps.lookupFile?.(path))?.path ?? null,
    aliases: !!fileReader.areSameFilePaths,
    fold: foldVaultPath,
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
  const blobRetryCache = deps.contentRuntime.createRetryCache();
  return {
    concurrency: deps.prepareConcurrency,
    version: () => deps.getDeviceFileRulesVersion?.(),
    authorize: async (_session: SyncRealtimeSession) => (await deps.getSyncToken()).vaultId,
    blocked: () => deps.onBlockedSyncFilesChange?.(),
    open(store: SyncPushStore, vaultId: string, version?: number) {
      const allowed = (path: string) => {
        if (deps.getDeviceFileRulesVersion?.() !== version || deps.isDeviceFileExcluded?.(path)) {
          throw new DeviceFileRulesChangedError();
        }
      };
      const key = deps.getRemoteVaultKey();
      const keys = operationKeys(() => key);
      let cancelTimer: (() => void) | undefined;
      return {
        ...common, ...entryStore(store), ...checkpoints(store),
        vaultId, allowed,
        writer: { ...mutationIO(keys.context), dispose: keys.dispose },
        cache: () => blobRetryCache.share(vaultId),
        timer: (ms: number) => new Promise<void>(resolve => {
          const timer = timers.setTimeout(resolve, ms);
          cancelTimer = () => { timers.clearTimeout(timer); resolve(); };
        }),
        cancel() { cancelTimer?.(); cancelTimer = undefined; },
        uploads: {
          ...files,
          async upload(blobId: string, path: string, bytes: Uint8Array, transfer: Transfer) {
            const beforeRequest = () => allowed(path);
            try {
              beforeRequest();
              await deps.blobClient.uploadBlob(vaultId, blobId, bytes, transfer, beforeRequest);
            } catch (error) {
              if (error instanceof SyncBlobUploadError) return error;
              throw error;
            }
          },
        },
      };
    },
  };
}

class PushNoProgressError extends Error {
  constructor() {
    super("Push repeatedly requeued an entry without accepting it.");
    this.name = "PushNoProgressError";
  }
}
