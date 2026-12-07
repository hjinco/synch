import type {
  RestoreEntryVersionPayload,
  PurgeDeletedEntryPayload,
  EntryVersionPageCursor,
  DeletedEntryPageCursor,
  EntryVersionsResponse,
  DeletedEntriesResponse,
  EntryVersionRestoredResponse,
  EntryVersionsRestoredResponse,
  DeletedEntriesPurgedResponse,
} from "./history-contracts";
import type { ListEntryStatesRequest, ListEntryStatesResponse } from "./pull-contracts";

export type PresencePosition = {
  line: number;
  ch: number;
};

export type PresenceSelection = {
  anchor: PresencePosition;
  head: PresencePosition;
};

export interface SocketClose {
  code: number;
  reason: string;
}

export interface SyncRealtimeCallbacks {
  onCursorAdvanced: (cursor: number) => void;
  onStorageStatusUpdated: (status: SyncStorageStatus) => void;
  onPolicyUpdated: (policy: SyncPolicy, storageStatus: SyncStorageStatus) => void;
  onPresenceUpdated: (update: PresenceUpdatedPush) => void;
  onPresenceCleared: (presenceId: string) => void;
  onPresenceAvailabilityChanged: (enabled: boolean) => void;
  onClose: (event: SocketClose) => void;
  onError: (error: Error) => void;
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
  listEntryStates(input: ListEntryStatesRequest): Promise<ListEntryStatesResponse>;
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
