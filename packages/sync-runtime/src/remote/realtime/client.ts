import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { socketTransport, type SocketIO } from "./socket";
import type { SyncRealtimeClientOptions, WebSocketFactory } from "./protocol";
import { toWebSocketUrl } from "./url";
import {
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
  SYNC_WEBSOCKET_PROTOCOL,
} from "./socket-protocol";

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 10_000;

export interface SocketSource {
  transport(): SocketIO;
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
    // Scripted peers observe the starting cursor. Rust sends it in hello.
    _lastKnownCursor: number,
  ): Promise<SocketSource> {
    return {
      transport: () => socketTransport(() => this.webSocketFactory.create(
        toWebSocketUrl(apiBaseUrl, token.vaultId),
        [SYNC_WEBSOCKET_PROTOCOL, `${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token.token}`],
      ), token.vaultId, this.options),
    };
  }
}
