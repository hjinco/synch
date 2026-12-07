import type { SyncRealtimeCallbacks, SyncRealtimeConnectionError, SyncRealtimeError } from "../realtime-contracts";

export interface SocketErrors {
  connection(message: string): SyncRealtimeConnectionError;
  server(code: string, message: string, expected?: number, received?: number): SyncRealtimeError;
}

export interface SocketIO {
  callbacks: SyncRealtimeCallbacks;
  send(frame: object): void;
  start(): void;
  deadline(id: string, serial: bigint, heartbeat: boolean): (() => void) | undefined;
  detach(): void;
  disconnect(): void;
}
