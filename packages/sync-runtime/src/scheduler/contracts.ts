import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncRealtimeSession } from "../realtime-contracts";

export type ErrorKind = "history" | "unavailable" | "paused" | "connection" | "rules";

export type Timer = "push" | "syncRetry" | "reconnect" | "poll";

export interface Credentials {
  token: SyncTokenResponse;
  signal: AbortSignal;
  cursor(): Promise<number>;
}

export interface IsolatedIO {
  aborted(): boolean;
  mismatch(message: string): Error;
  cursor(): Promise<number>;
  token(): Promise<SyncTokenResponse>;
  open(token: SyncTokenResponse, cursor: number, events: { fail(error: Error): void; close(): void }): Promise<SyncRealtimeSession>;
  detach(): void;
}

export interface ReplicaIO extends IsolatedIO {
  /** The replica store's entry records. Rust reads them directly. */
  tables(): import("../store/ports").SyncEntryTables;
}

export type SyncStopScope = "auto-sync" | "all-sessions";
