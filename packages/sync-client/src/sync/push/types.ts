import type { LocalFileStat } from "../state/entry/local";
import type { FileTransferLog } from "../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../diagnostics/types";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncedEntryMetadata } from "../content/content";
import type { SyncCryptoContext } from "../crypto/crypto";
import type { CommitMutationPayload } from "../remote/realtime/protocol";
import type {
  SyncBlobStore,
  SyncEntryStore,
  SyncLocalEntryStore,
  SyncMutationStore,
  SyncPushAcceptanceStore,
  SyncRemoteEntryStore,
  SyncReconcileStore,
} from "../store/ports";
import type { PendingMutationBlockedReason } from "../store/records";
import type { PushBlobRetryCache } from "./upload/retry-cache";
import type { SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";

export interface PushMutationDeps extends SyncContentRuntimeDeps {
  diagnostics?: SyncDiagnostics;
  syncCryptoContext: Pick<SyncCryptoContext, "encryptMetadata" | "decryptMetadata" | "encryptBlob" | "encryptFile">;
  isDeviceMutationExcluded?: (path: string) => boolean;
  isExcludedAlias?: (path: string) => boolean | Promise<boolean>;
  assertUploadAllowed?: (path: string) => void;
  fileReader: LocalFileReader;
  conflictFileWriter?: ConflictFileWriter;
  blobClient: Pick<SyncBlobClient, "uploadBlob">;
  remotelyStagedBlobIds: Set<string>;
  blobRetryCache?: PushBlobRetryCache;
  onConflict?: (event: PushConflictEvent) => void;
  now?: () => number;
}

export interface LocalFileReader extends SyncVaultPathExclusions, SyncVaultPathAliases {
  readBytes(path: string): Promise<Uint8Array>;
  statFile?(path: string): Promise<LocalFileStat | null>;
  /** Optional size-only lookup used to reserve memory before readBytes starts. */
  getFileSize?(path: string): Promise<number>;
}

export interface PushConflictEvent {
  entryId: string;
  op: "upsert" | "delete";
  originalPath: string;
  conflictPath: string | null;
}

export type PushMutationRejectionResult =
  | { status: "conflict"; conflictsCreated: number }
  | { status: "stale" }
  | { status: "retry" };

export interface PreparedPushMutation {
  kind: "ready";
  transfer?: FileTransferLog;
  commitPayload: CommitMutationPayload;
  metadata: SyncedEntryMetadata;
  localHash: string | null;
  encryptedBytes: Uint8Array | null;
  release?: () => void;
}

export interface PushMutationStore
  extends Pick<SyncEntryStore, "getEntryById" | "getEntryByPath">,
    Pick<SyncRemoteEntryStore, "applyRemoteState" | "getRemoteStateById">,
    Pick<SyncReconcileStore, "applyReconcileEntryUpdates">,
    Pick<SyncLocalEntryStore, "getLocalStateById" | "clearLocalState">,
    Pick<
      SyncMutationStore,
      | "clearDirtyEntryByMutationId"
      | "getDirtyEntryMutation"
      | "updateDirtyEntry"
    >,
    Pick<SyncBlobStore, "putBlob">,
    SyncPushAcceptanceStore {}

export type PreparePushMutationResult =
  | PreparedPushMutation
  | { kind: "retry" }
  | { kind: "deferred" }
  | { kind: "blocked"; reason: PendingMutationBlockedReason }
  | { kind: "stopAfterBatch"; reason: "storage_quota_exceeded" };
