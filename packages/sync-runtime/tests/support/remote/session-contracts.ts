import type { SocketSource } from "../../../src/transport/realtime/client";
import type {
  RestoreEntryVersionPayload,
  EntryVersionsResponse,
  DeletedEntriesResponse,
  EntryVersionRestoredResponse,
  EntryVersionsRestoredResponse,
  DeletedEntriesPurgedResponse,
} from "./history";
import type { DeletedEntryPageCursor, EntryVersionPageCursor, PurgeDeletedEntryPayload } from "../../../src/types";
import type { ListEntryStatesRequest, ListEntryStatesResponse } from "./pull";
import type { PresenceSelection, PresenceUpdatedPush, SocketClose, SyncPolicy, SyncStorageStatus } from "../../../src/transport/realtime/contracts";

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

export interface SyncRealtimeSession extends SocketSource {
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
  commitMutations(mutations: CommitMutationPayload[]): Promise<CommitMutationsResult>;
  close(): void;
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
