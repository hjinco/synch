import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { socketTransport, type SocketIO } from "./socket";
import type { SyncRealtimeClientOptions, WebSocketFactory } from "./protocol";
import { socketDefaults, socketUrl } from "../../wasm/bindings.js";

export interface SocketSource {
  transport(renewToken: () => Promise<string | undefined>): SocketIO;
}

export class SyncRealtimeClient {
  private readonly defaults = socketDefaults();
  private readonly options: SyncRealtimeClientOptions;

  constructor(
    private readonly webSocketFactory: WebSocketFactory,
    options: Partial<SyncRealtimeClientOptions> = {},
  ) {
    this.options = {
      requestTimeoutMs: options.requestTimeoutMs ?? this.defaults.requestTimeoutMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? this.defaults.heartbeatIntervalMs,
      heartbeatTimeoutMs: options.heartbeatTimeoutMs ?? this.defaults.heartbeatTimeoutMs,
    };
  }

  async openSession(
    apiBaseUrl: string,
    token: SyncTokenResponse,
    // Scripted peers observe the starting cursor. Rust sends it in hello.
    _lastKnownCursor: number,
  ): Promise<SocketSource> {
    return {
      transport: (renewToken) =>
        socketTransport(
          () =>
            this.webSocketFactory.create(socketUrl(apiBaseUrl, token.vaultId), [
              this.defaults.protocol,
              `${this.defaults.authPrefix}${token.token}`,
            ]),
          token.vaultId,
          this.options,
          renewToken,
        ),
    };
  }
}
