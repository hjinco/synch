import type {
  BLOCK_GET_BATCH,
  BLOCK_PUT_BATCH,
  StorageStatusSnapshot,
  VaultPolicySnapshot,
  VaultOperations,
  V3CommitResult,
  V3_OBJECT_LIMITS,
} from "../../../engine";
import type { PresenceSelection } from "./requests";
import type { fileFailure, SOCKET_FILES } from "../v3/socket-files";

type Entries = VaultOperations["entries"];
type Reply<T extends string, Data> = { type: T; requestId: string } & Data;
type Commit = Awaited<ReturnType<Entries["commit"]>>;
type Restore = Awaited<ReturnType<Entries["restore"]>>;

export type CommitMutationsCommittedMessage = Reply<
  "commit_mutations_committed",
  Pick<Commit | V3CommitResult, "cursor" | "results">
>;
export type EntryStatesListedMessage = Reply<
  "entry_states_listed",
  Awaited<ReturnType<Entries["listStates"]>>
>;
export type EntryVersionsListedMessage = Reply<
  "entry_versions_listed",
  Awaited<ReturnType<Entries["listVersions"]>>
>;
export type DeletedEntriesListedMessage = Reply<
  "deleted_entries_listed",
  Awaited<ReturnType<Entries["listDeleted"]>>
>;
export type EntryVersionsRestoredMessage = Reply<
  "entry_versions_restored",
  Pick<Restore, "cursor" | "results">
>;
export type DeletedEntriesPurgedMessage = Reply<
  "deleted_entries_purged",
  Pick<Awaited<ReturnType<Entries["purge"]>>, "results">
>;

// Released clients require this wire field and interpret zero as unlimited.
export function socketPolicy(policy: VaultPolicySnapshot) {
  return { ...policy, maxFileSizeBytes: 0 } as const;
}

export type HelloAckMessage = {
  type: "hello_ack";
  apiVersion: string;
  requestId: string;
  cursor: number;
  policy: ReturnType<typeof socketPolicy>;
  storageStatus: StorageStatusSnapshot;
  objectLimits: typeof V3_OBJECT_LIMITS;
  blockPutBatch: typeof BLOCK_PUT_BATCH;
  blockGetBatch: typeof BLOCK_GET_BATCH;
  socketFiles: typeof SOCKET_FILES;
  presenceSupported: true;
  reauthenticateAfterMs: number;
};

export type CursorAdvancedMessage = {
  type: "cursor_advanced";
  cursor: number;
};

export type StorageStatusUpdatedMessage = {
  type: "storage_status_updated";
  storageStatus: StorageStatusSnapshot;
};

export type PolicyUpdatedMessage = {
  type: "policy_updated";
  objectLimits: typeof V3_OBJECT_LIMITS;
  policy: ReturnType<typeof socketPolicy>;
  storageStatus: StorageStatusSnapshot;
};

export type PresenceUpdatedMessage = {
  type: "presence_updated";
  presenceId: string;
  entryId: string;
  userId: string;
  displayName: string;
  selection: PresenceSelection;
};

export type PresenceClearedMessage = {
  type: "presence_cleared";
  presenceId: string;
};

export type PresenceAvailabilityMessage = {
  type: "presence_availability";
  enabled: boolean;
};

export type LocalVaultDetachedMessage = {
  type: "local_vault_detached";
  requestId: string;
};

export type HeartbeatAckMessage = {
  type: "heartbeat_ack";
  requestId: string;
};

export type EntryVersionRestoredMessage = {
  type: "entry_version_restored";
  requestId: string;
  entryId: string;
  restoredFromVersionId: string;
  restoredFromRevision: number;
  cursor: number;
  revision: number;
};

export type SessionErrorMessage = {
  type: "session_error";
  code: string;
  message: string;
};

type RequestFailedMessage<Type extends string> = {
  type: Type;
  requestId: string;
  code: string;
  message: string;
};

export type ServerControlMessage =
  | Reply<
      "put_block_commit_result",
      { result: V3CommitResult["results"][number] | { status: "pending"; transferId: string } }
    >
  | ReturnType<typeof fileFailure>
  | HelloAckMessage
  | Reply<"reauthenticated", { reauthenticateAfterMs: number }>
  | { type: "reauthentication_failed"; requestId: string }
  | CursorAdvancedMessage
  | StorageStatusUpdatedMessage
  | PolicyUpdatedMessage
  | LocalVaultDetachedMessage
  | HeartbeatAckMessage
  | CommitMutationsCommittedMessage
  | RequestFailedMessage<"commit_mutations_failed">
  | EntryStatesListedMessage
  | RequestFailedMessage<"entry_states_list_failed">
  | EntryVersionsListedMessage
  | RequestFailedMessage<"entry_versions_list_failed">
  | DeletedEntriesListedMessage
  | RequestFailedMessage<"deleted_entries_list_failed">
  | EntryVersionRestoredMessage
  | EntryVersionsRestoredMessage
  | DeletedEntriesPurgedMessage
  | RequestFailedMessage<"deleted_entries_purge_failed">
  | RequestFailedMessage<"entry_restore_failed">
  | SessionErrorMessage
  | PresenceUpdatedMessage
  | PresenceClearedMessage
  | PresenceAvailabilityMessage;

export type CommitMutationsResult = {
  message: CommitMutationsCommittedMessage;
  broadcastCursor: number | null;
};

export type RestoreEntryVersionResult = {
  message: EntryVersionRestoredMessage;
  broadcastCursor: number | null;
};

export type RestoreEntryVersionsResult = {
  message: EntryVersionsRestoredMessage;
  broadcastCursor: number | null;
};

export type DeletedEntriesPurgeResult = {
  message: DeletedEntriesPurgedMessage;
};
