import type { SocketClose } from "./contracts";

export interface SyncSocketEvents {
  open: unknown;
  message: { data: unknown };
  error: unknown;
  close: SocketClose;
}

/** A host socket carries one connection. The scheduler owns reconnects. */
export interface SyncSocket {
  addEventListener<K extends keyof SyncSocketEvents>(
    type: K,
    listener: (event: SyncSocketEvents[K]) => void,
  ): void;
  removeEventListener<K extends keyof SyncSocketEvents>(
    type: K,
    listener: (event: SyncSocketEvents[K]) => void,
  ): void;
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
