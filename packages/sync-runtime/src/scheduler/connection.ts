import type { Operations } from "../wasm/bindings.js";
import type { ConnectionIO, ReplicaIO } from "../wasm/scheduler-ports";
import { connectionIO, replicaIO, isolatedIO } from "./session-io";
import type { SyncAutoLoopDeps } from "./contracts";

export interface SchedulerConnection {
  /** Pass to every scheduling method on `Operations`. */
  readonly connection: ConnectionIO;
  /** A read-only pull for this runtime's lifetime. */
  replica(): ReplicaIO;
  /** Abort isolated history sessions, for example before detaching the vault. */
  cancelHistory(): void;
}

// Rust schedules sync work. JS owns only the sockets and their abort lifetimes.
export function schedulerConnection(deps: SyncAutoLoopDeps, ops: () => Operations): SchedulerConnection {
  const lifetime = new AbortController();
  let historyLifetime = new AbortController();
  const cancelHistory = () => {
    historyLifetime.abort();
    historyLifetime = new AbortController();
  };
  const connection = connectionIO(deps, ops, {
    isolatedHistory: () => isolatedIO(deps, historyLifetime.signal),
    cancelHistory,
    cancelReplica: () => lifetime.abort(),
  });
  return { connection, replica: () => replicaIO(deps, lifetime.signal), cancelHistory };
}
