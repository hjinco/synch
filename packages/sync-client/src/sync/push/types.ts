import type { SyncEngineContract, LocalFileStat, SyncedEntryMetadata } from "@synch/sync-engine";
import type { FileTransferLog } from "../diagnostics/file-transfer";
import type { ConflictFileWriter } from "../conflict/conflict-file";
import type { StageContentDeps } from "../content-storage/stage";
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
import type { PendingMutationBlockedReason, PendingMutationRow } from "../store/records";
import type { SyncVaultPathAliases, SyncVaultPathExclusions } from "../vault/ports";

export interface PushMutationDeps extends StageContentDeps {
  engine: Pick<SyncEngineContract, "planUpload" | "planRejection">;
  syncCryptoContext: StageContentDeps["syncCryptoContext"] & Pick<SyncCryptoContext, "encryptMetadata" | "decryptMetadata">;
  isDeviceFileExcluded?: (path: string) => boolean;
  isExcludedAlias?: (path: string) => boolean | Promise<boolean>;
  fileReader: LocalFileReader;
  conflictFileWriter?: ConflictFileWriter;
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

export type StalePushMutation = Pick<PendingMutationRow, "entryId" | "baseRevision">;

export interface PushPendingMutationsOptions {
  /** Drain these entries before admitting the rest of the pending queue. */
  priorityEntryIds?: readonly string[];
}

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
