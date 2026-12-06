import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { SyncRealtimeApiSession } from "./api-session";
import { openSocketSession } from "./socket-session";
import type {
  SyncRealtimeCallbacks,
  SyncRealtimeClientOptions,
  SyncRealtimeSession,
  WebSocketFactory,
} from "./protocol";
import { expectReply } from "./protocol";
import { toWebSocketUrl } from "./url";
import {
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
  SYNC_WEBSOCKET_PROTOCOL,
} from "./socket-protocol";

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
    signal?: AbortSignal,
  ): Promise<SyncRealtimeSession> {
    const socket = this.webSocketFactory.create(
      toWebSocketUrl(apiBaseUrl, token.vaultId),
      [SYNC_WEBSOCKET_PROTOCOL, `${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token.token}`],
    );

    const transport = await openSocketSession(socket, token.vaultId, callbacks, this.options, signal);
    const cancel = () => transport.close();
    signal?.addEventListener("abort", cancel);
    try {
      if (signal?.aborted) throw new Error("Sync session was stopped.");
      const hello = await transport.request({
        type: "hello",
        lastKnownCursor,
      });
      if (signal?.aborted) throw new Error("Sync session was stopped.");
      expectReply(hello, "hello_ack", "hello");
      transport.startHeartbeat();
      return new SyncRealtimeApiSession(transport, hello);
    } catch (error) {
      transport.close();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
}
