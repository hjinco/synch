import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncRealtimeSession } from "../realtime-contracts";
import type { PushPendingMutationsResult } from "./push-ports";

export interface ScheduleStatus {
  generation: bigint;
  active: boolean;
  liveAndIdle: boolean;
  pendingPull: boolean;
  pendingPush: boolean;
}

export interface DrainIO {
  connect(): Promise<boolean>;
  pull(): Promise<void>;
  push(priority: string[]): Promise<PushPendingMutationsResult>;
  quota(): Promise<void>;
  base(id: string): Promise<number | null>;
  deferred(id: string): Promise<boolean>;
  recover(ids: string[]): Promise<boolean>;
  stale(): Error;
  reset(): void;
  terminal(error: unknown): boolean;
  priority(error: unknown): readonly string[] | undefined;
  report(error: unknown): void;
  retryState(): { reconnecting: boolean; retrying: boolean; deferred: boolean; baseMs: number; maxMs: number };
  retry(retry: { attempt: number; delayMs: number } | null): void;
}

interface Credentials {
  token: SyncTokenResponse;
  signal: AbortSignal;
  cursor(): Promise<number>;
}

export interface ConnectionIO {
  credentials(): Promise<Credentials>;
  cursor(auth: Credentials): Promise<number>;
  open(auth: Credentials, cursor: number): Promise<SyncRealtimeSession>;
  abort(): void;
  mismatch(message: string): Error;
  terminal(error: unknown): boolean;
  report(error: unknown): void;
  state(name: "connecting" | "live" | "reconnecting"): void;
  base: number;
  max: number;
  retrying(): boolean;
  retry(delay: number): void;
  cancelRetry(): void;
  storage(session: SyncRealtimeSession | null): void;
  availability(enabled: boolean): void;
  resetPresence(): void;
  unblock(session: SyncRealtimeSession): Promise<boolean>;
  newlyIncluded(): Promise<boolean>;
  scheduled(): void;
  ready(): void;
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
  dirty(): Promise<boolean>;
  blocked(reason: "file_too_large" | "incompatible_path"): Promise<boolean>;
  pull(session: SyncRealtimeSession): Promise<unknown>;
}
