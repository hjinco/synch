import type { RemoteVaultUnavailableError, SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncRealtimeSession } from "../realtime-contracts";
import type { SyncOperationProgress } from "../diagnostics/user-visible-status";
import type { OpenPull, PushWork, RuntimeIO } from "./operation-ports";

type Report = (progress: SyncOperationProgress) => Promise<void>;

export interface SyncPipeline {
  host: RuntimeIO;
  begin(kind: "pull" | "push"): { report: Report; finish(): Promise<void> };
  preparePull(session: SyncRealtimeSession, report: Report): OpenPull;
  preparePush(session: SyncRealtimeSession, report: Report): PushWork;
}

export type TerminalError =
  | { type: "sync_paused"; error: Error }
  | { type: "remote_vault_unavailable"; error: RemoteVaultUnavailableError }
  | { type: "sync_history_mismatch"; error: Error };

export type Timer = "push" | "syncRetry" | "reconnect" | "poll";

interface SchedulerIO {
  cancelHistory(): void;
  cancelReplica(): void;
  armed(timer: Timer): boolean;
  timer(timer: Timer, delay?: number): void;
  debounce?: number;
  retryBase?: number;
  retryMax?: number;
  defer(): boolean;
  notify(deferred: boolean): void;
  idle(): void;
  polling(): boolean;
  pollReady(): boolean;
  scan(): Promise<{ filesQueuedForUpsert: number; filesQueuedForDelete: number }>;
  changed(): void;
  scanError(error: unknown): void;
  pipeline: SyncPipeline;
  quota(): Promise<void>;
  stopQuota(): void;
  revision(id: string): Promise<number | null>;
  deferred(id: string): Promise<boolean>;
  stale(): Error;
  priority(error: unknown): readonly string[] | undefined;
  reportSync(error: unknown): void;
  retryScheduled(retry: { attempt: number; delayMs: number }): void;
}

interface Credentials {
  token: SyncTokenResponse;
  signal: AbortSignal;
  cursor(): Promise<number>;
}

export interface ConnectionIO extends SchedulerIO {
  credentials(): Promise<Credentials>;
  cursor(auth: Credentials): Promise<number>;
  open(auth: Credentials, cursor: number): Promise<SyncRealtimeSession>;
  abort(): void;
  mismatch(message: string): Error;
  terminal(error: unknown): TerminalError | undefined;
  stopped(reason: TerminalError): void;
  report(error: unknown): void;
  state(name: "connecting" | "live" | "reconnecting"): void;
  base: number;
  max: number;
  storage(session: SyncRealtimeSession | null): void;
  availability(enabled: boolean): void;
  resetPresence(): void;
  unblock(session: SyncRealtimeSession): Promise<boolean>;
  newlyIncluded(): Promise<boolean>;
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
}
