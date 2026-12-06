import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type {
  EntryStatePageCursor,
  ListEntryStatesResponse,
} from "../changes";
import type { PresenceSelection } from "../presence";

export interface SyncRealtimeCallbacks {
  onCursorAdvanced: (cursor: number) => void;
  onStorageStatusUpdated: (status: SyncStorageStatus) => void;
  onPolicyUpdated: (policy: SyncPolicy, storageStatus: SyncStorageStatus) => void;
  onPresenceUpdated: (update: PresenceUpdatedPush) => void;
  onPresenceCleared: (presenceId: string) => void;
  onPresenceAvailabilityChanged: (enabled: boolean) => void;
  onClose: (event: SyncSocketEvents["close"]) => void;
  onError: (error: Error) => void;
}

export function normalizePresenceEntryIds(entryIds: string[]): string[] {
  return [...new Set(entryIds.map((entryId) => entryId.trim()).filter(Boolean))].slice(0, 100);
}

export type PresenceUpdatedPush = {
  presenceId: string;
  entryId: string;
  userId: string;
  displayName: string;
  selection: PresenceSelection;
};

export interface SyncStorageStatus {
  storageUsedBytes: number;
  storageLimitBytes: number;
}

export interface SyncPolicy {
  storageLimitBytes: number;
  maxFileSizeBytes: number;
}

export interface CommitMutationPayload {
  mutationId: string;
  entryId: string;
  op: "upsert" | "delete";
  baseRevision: number;
  blobId: string | null;
  encryptedMetadata: string;
}

export interface CommitAcceptedResult {
  cursor: number;
  entryId: string;
  revision: number;
}

export type CommitMutationBatchResult =
  | ({
      status: "accepted";
      mutationId: string;
    } & CommitAcceptedResult)
  | {
      status: "rejected";
      mutationId: string;
      entryId: string;
      code: string;
      message: string;
      expectedBaseRevision?: number;
      receivedBaseRevision?: number;
    };

export interface CommitMutationsResult {
  cursor: number;
  results: CommitMutationBatchResult[];
}

export interface RestoreEntryVersionPayload {
  entryId: string;
  versionId: string;
  baseRevision: number;
  op: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
}

export interface PurgeDeletedEntryPayload {
  entryId: string;
  revision: number;
}

export interface SyncRealtimeSession {
  serverCursor: number;
  storageUsedBytes: number;
  storageLimitBytes: number;
  maxFileSizeBytes: number;
  /** Whether the server advertised support for ephemeral presence messages. */
  presenceSupported?: boolean;
  watchStorageStatus(): void;
  unwatchStorageStatus(): void;
  watchPresence(entryIds: string[]): void;
  unwatchPresence(): void;
  updatePresence(entryId: string, selection: PresenceSelection): void;
  clearPresence(): void;
  listEntryStates(input: {
    sinceCursor: number;
    targetCursor: number | null;
    after: EntryStatePageCursor | null;
    limit: number;
    /** Optional targeted recovery; older servers may return an unfiltered page. */
    entryIds?: string[];
  }): Promise<ListEntryStatesResponse>;
  listEntryVersions(input: {
    entryId: string;
    before: EntryVersionPageCursor | null;
    limit: number;
  }): Promise<EntryVersionsResponse>;
  listDeletedEntries(input: {
    before: DeletedEntryPageCursor | null;
    limit: number;
  }): Promise<DeletedEntriesResponse>;
  restoreEntryVersion(
    input: RestoreEntryVersionPayload,
  ): Promise<EntryVersionRestoredResponse>;
  restoreEntryVersions(
    input: RestoreEntryVersionPayload[],
  ): Promise<EntryVersionsRestoredResponse>;
  purgeDeletedEntries(
    input: PurgeDeletedEntryPayload[],
  ): Promise<DeletedEntriesPurgedResponse>;
  detachLocalVault(): Promise<void>;
  commitMutation(mutation: CommitMutationPayload): Promise<CommitAcceptedResult>;
  commitMutations(mutations: CommitMutationPayload[]): Promise<CommitMutationsResult>;
  close(): void;
}

export interface EntryVersionPageCursor {
  capturedAt: number;
  versionId: string;
}

export interface DeletedEntryPageCursor {
  deletedAt: number;
  entryId: string;
}

export interface EntryVersion {
  versionId: string;
  sourceRevision: number;
  op: "upsert" | "delete";
  blobId: string | null;
  encryptedMetadata: string;
  reason: "auto" | "before_delete" | "before_restore" | "manual";
  capturedAt: number;
}

export interface EntryVersionsResponse {
  entryId: string;
  versions: EntryVersion[];
  hasMore: boolean;
  nextBefore: EntryVersionPageCursor | null;
}

export interface DeletedEntry {
  entryId: string;
  revision: number;
  encryptedMetadata: string;
  deletedAt: number;
}

export interface DeletedEntriesResponse {
  entries: DeletedEntry[];
  hasMore: boolean;
  nextBefore: DeletedEntryPageCursor | null;
}

export interface EntryVersionRestoredResponse {
  entryId: string;
  restoredFromVersionId: string;
  restoredFromRevision: number;
  cursor: number;
  revision: number;
}

export type RestoreEntryVersionBatchResult =
  | ({
      status: "accepted";
    } & EntryVersionRestoredResponse)
  | {
      status: "rejected";
      entryId: string;
      versionId: string;
      code: string;
      message: string;
      expectedBaseRevision?: number;
      receivedBaseRevision?: number;
    };

export interface EntryVersionsRestoredResponse {
  cursor: number;
  results: RestoreEntryVersionBatchResult[];
}

export type PurgeDeletedEntryBatchResult =
  | {
      status: "accepted";
      entryId: string;
    }
  | {
      status: "rejected";
      entryId: string;
      code: string;
      message: string;
      expectedRevision?: number;
    };

export interface DeletedEntriesPurgedResponse {
  results: PurgeDeletedEntryBatchResult[];
}

export class SyncRealtimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: {
      expectedBaseRevision?: number;
      receivedBaseRevision?: number;
    } = {},
  ) {
    super(message);
    this.name = "SyncRealtimeError";
  }
}

export class SyncRealtimeConnectionError extends Error {
  readonly cause?: unknown;

  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.name = "SyncRealtimeConnectionError";
    this.cause = options.cause;
  }
}

export interface SyncSocketEvents {
  open: unknown;
  message: { data: unknown };
  error: unknown;
  close: { code: number; reason: string };
}

/** A host socket carries one connection. The scheduler owns reconnects. */
export interface SyncSocket {
  addEventListener<K extends keyof SyncSocketEvents>(type: K, listener: (event: SyncSocketEvents[K]) => void): void;
  removeEventListener<K extends keyof SyncSocketEvents>(type: K, listener: (event: SyncSocketEvents[K]) => void): void;
  send(text: string): void;
  close(): void;
}

export interface WebSocketFactory {
  create(url: string, protocols: string[]): SyncSocket;
}

export interface SyncRealtimeClientOptions {
  requestTimeoutMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
}

export interface HelloAckMessage {
  type: "hello_ack";
  requestId: string;
  cursor: number;
  policy: SyncPolicy;
  storageStatus: SyncStorageStatus;
  /** Older servers omit this flag. */
  presenceSupported?: boolean;
}

type Reply<Type extends string> = { type: Type; requestId: string };

export type ServerMessage =
  | HelloAckMessage
  | { type: "cursor_advanced"; cursor: number }
  | { type: "storage_status_updated"; storageStatus: SyncStorageStatus }
  | { type: "policy_updated"; policy: SyncPolicy; storageStatus: SyncStorageStatus }
  | ({ type: "presence_updated" } & PresenceUpdatedPush)
  | { type: "presence_cleared"; presenceId: string }
  | { type: "presence_availability"; enabled: boolean }
  | (Reply<"commit_accepted"> & CommitAcceptedResult)
  | (Reply<"commit_mutations_committed"> & CommitMutationsResult)
  | (Reply<"entry_states_listed"> & ListEntryStatesResponse)
  | (Reply<"entry_versions_listed"> & EntryVersionsResponse)
  | (Reply<"deleted_entries_listed"> & DeletedEntriesResponse)
  | (Reply<"entry_version_restored"> & EntryVersionRestoredResponse)
  | (Reply<"entry_versions_restored"> & EntryVersionsRestoredResponse)
  | (Reply<"deleted_entries_purged"> & DeletedEntriesPurgedResponse)
  | Reply<"local_vault_detached">
  | Reply<"heartbeat_ack">
  | (Reply<"commit_rejected"> & {
      code: string;
      message: string;
      expectedBaseRevision?: number;
      receivedBaseRevision?: number;
    })
  | (Reply<
      | "commit_mutations_failed"
      | "entry_states_list_failed"
      | "entry_versions_list_failed"
      | "deleted_entries_list_failed"
      | "entry_restore_failed"
      | "deleted_entries_purge_failed"
    > & { code: string; message: string })
  | { type: "session_error"; code: string; message: string };

export type RealtimeSessionState = {
  storageStatus: SyncStorageStatus;
  policy: SyncPolicy;
};

export type { EntryStatePageCursor, ListEntryStatesResponse, SyncTokenResponse };

export function expectReply<T extends Extract<ServerMessage, { requestId: string }>["type"]>(
  message: ServerMessage,
  expected: T,
  operation: string,
): asserts message is Extract<ServerMessage, { type: T }> {
  if (message.type !== expected) {
    const article = expected.startsWith("entry_") ? "an" : "a";
    throw new Error(`${operation} did not produce ${article} ${expected} response`);
  }
}
