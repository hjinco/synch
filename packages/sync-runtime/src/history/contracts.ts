import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import type { SyncEntryStore, SyncMutationStore } from "../store/ports";

export interface HistoryDeps extends SyncContentRuntimeDeps {
  getSyncToken: () => Promise<SyncTokenResponse>;
  getStore: () => SyncVersionHistoryStore;
  getRemoteVaultKey: () => Uint8Array;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
  withRealtimeSession: <T>(
    work: (session: SyncRealtimeSession) => Promise<T>,
  ) => Promise<T>;
  runLocalMutationWork: <T>(work: () => Promise<T>) => Promise<T>;
  pullOnce: (session: SyncRealtimeSession) => Promise<void>;
  recoverUnconfirmedRestore: (session: SyncRealtimeSession) => Promise<void>;
}

export interface SyncVersionHistoryStore
  extends Pick<
      SyncEntryStore,
      "getEntryByPath"
    >,
    Pick<SyncMutationStore, "getDirtyEntryMutation"> {}
