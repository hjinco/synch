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

export interface ReplicaIO {
  dirty(): Promise<boolean>;
  blocked(reason: "file_too_large" | "incompatible_path"): Promise<boolean>;
  pull(): Promise<void>;
}

export interface SessionIO {
  attached(): boolean;
  mismatch(): Error;
  subscribe(): void;
  unblock(): Promise<boolean>;
  newlyIncluded(): Promise<boolean>;
  scheduled(): void;
  live(): void;
  ready(): void;
}
