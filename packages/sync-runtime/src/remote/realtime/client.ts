import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { openSocketSession } from "./socket";
import type { SyncRealtimeCallbacks } from "../../realtime-contracts";
import type { SyncRealtimeClientOptions, WebSocketFactory } from "./protocol";
import { toWebSocketUrl } from "./url";
import {
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
  SYNC_WEBSOCKET_PROTOCOL,
} from "./socket-protocol";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

type Session = import("../../bindings.js").RealtimeSession;

/** Rust consumes the returned handle. Socket listeners retain their own handle. */
export interface SessionHandle {
  share(): Session | Promise<Session>;
}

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
  ): Promise<SessionHandle> {
    const socket = this.webSocketFactory.create(
      toWebSocketUrl(apiBaseUrl, token.vaultId),
      [SYNC_WEBSOCKET_PROTOCOL, `${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token.token}`],
    );

    const transport = await openSocketSession(socket, token.vaultId, callbacks, this.options, signal);
    const cancel = () => transport.close();
    signal?.addEventListener("abort", cancel);
    try {
      if (signal?.aborted) throw new Error("Sync session was stopped.");
      await transport.hello(lastKnownCursor);
      if (signal?.aborted) throw new Error("Sync session was stopped.");
      transport.startHeartbeat();
      return transport;
    } catch (error) {
      transport.close();
      throw error;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
}
