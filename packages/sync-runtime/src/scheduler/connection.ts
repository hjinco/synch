import type { Operations } from "../bindings.js";
import type { SyncContentRuntimeDeps } from "../content/content-runtime";
import { operationKeys } from "../host/keys";
import { blobFetch } from "../host/remote";
import type { SyncBlobClient } from "../remote/transfer/blob-client";
import type { SyncStore } from "../store/ports";
import type { ConnectionIO, ReplicaIO, SyncAutoLoopDeps } from "./contracts";
import { connectionIO, isolatedIO, replicaIO } from "./session";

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

export type HistoryIO = ReturnType<typeof historyIO>;

export function historyIO(deps: SyncContentRuntimeDeps & {
  connection: ConnectionIO;
  getStore(): SyncStore;
  getRemoteVaultKey(): Uint8Array;
  getSyncToken(): Promise<{ vaultId: string }>;
  blobClient: SyncBlobClient;
}) {
  return {
    connection: deps.connection,
    cipher: operationKeys(() => deps.getRemoteVaultKey()).cipher,
    store: () => deps.getStore(),
    blobs: blobFetch(deps),
    text(bytes: Uint8Array) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return null;
      }
    },
  };
}
