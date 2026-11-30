import type { SyncTokenResponse } from "./client";
import { SyncRealtimeApiSession } from "./realtime-api-session";
import { SyncRealtimeSocketSession, waitForOpen } from "./realtime-socket-session";
import type {
  RealtimeSessionState,
  SyncPolicy,
  SyncStorageStatus,
  SyncRealtimeCallbacks,
  SyncRealtimeClientOptions,
  SyncRealtimeSession,
  WebSocketFactory,
} from "./realtime-types";
import { toWebSocketUrl } from "./realtime-url";
import {
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
  SYNC_WEBSOCKET_PROTOCOL,
} from "./socket-protocol";

export type {
  CommitAcceptedResult,
  CommitMutationBatchResult,
  CommitMutationPayload,
  CommitMutationsResult,
  DeletedEntriesResponse,
  DeletedEntriesPurgedResponse,
  DeletedEntry,
  DeletedEntryPageCursor,
  EntryVersion,
  EntryVersionPageCursor,
  EntryVersionRestoredResponse,
  EntryVersionsRestoredResponse,
  EntryVersionsResponse,
  RestoreEntryVersionBatchResult,
  RestoreEntryVersionPayload,
  PurgeDeletedEntryBatchResult,
  PurgeDeletedEntryPayload,
  PresenceUpdatedPush,
  SyncPolicy,
  SyncRealtimeCallbacks,
  SyncRealtimeClientOptions,
  SyncRealtimeSession,
  SyncStorageStatus,
  WebSocketFactory,
} from "./realtime-types";
export { SyncRealtimeConnectionError, SyncRealtimeError } from "./realtime-types";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

export class SyncRealtimeClient {
  private readonly options: SyncRealtimeClientOptions;

  constructor(
    private readonly webSocketFactory: WebSocketFactory,
    options: Partial<SyncRealtimeClientOptions> = {},
  ) {
    this.options = {
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS,
    };
  }

  async openSession(
    apiBaseUrl: string,
    token: SyncTokenResponse,
    lastKnownCursor: number,
    callbacks: SyncRealtimeCallbacks,
  ): Promise<SyncRealtimeSession> {
    const socket = this.webSocketFactory.create(
      toWebSocketUrl(apiBaseUrl, token.vaultId),
      [SYNC_WEBSOCKET_PROTOCOL, `${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token.token}`],
    );

    await waitForOpen(socket, token.vaultId);
    const state: RealtimeSessionState = {
      storageStatus: {
        storageUsedBytes: 0,
        storageLimitBytes: 0,
      },
      policy: {
        storageLimitBytes: 0,
        maxFileSizeBytes: 0,
      },
    };
    function updateStorage(status: SyncStorageStatus, policy: SyncPolicy): SyncStorageStatus {
      if (!policy) throw new Error("sync websocket response is missing its policy");
      state.policy = policy;
      state.storageStatus = {
        storageUsedBytes: status.storageUsedBytes,
        storageLimitBytes: policy.storageLimitBytes,
      };
      return state.storageStatus;
    }

    const transport = new SyncRealtimeSocketSession(
      socket,
      {
        ...callbacks,
        onStorageStatusUpdated(status) {
          callbacks.onStorageStatusUpdated(updateStorage(status, state.policy));
        },
        onPolicyUpdated(policy, status) {
          callbacks.onPolicyUpdated(policy, updateStorage(status, policy));
        },
      },
      this.options,
    );
    try {
      const hello = await transport.request({
        type: "hello",
        lastKnownCursor,
      });
      if (hello.type !== "hello_ack") {
        throw new Error("hello did not produce a hello_ack response");
      }
      updateStorage(hello.storageStatus, hello.policy);
      transport.startHeartbeat();
      return new SyncRealtimeApiSession(transport, hello, state);
    } catch (error) {
      transport.close();
      throw error;
    }
  }
}
