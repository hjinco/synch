import type { SyncAutoLoopDeps } from "./contracts";
import { SyncRealtimeError, type SyncRealtimeSession } from "../remote/realtime/protocol";
import type { ReplicaIO } from "../wasm/scheduler-ports";

type SessionDeps = Pick<SyncAutoLoopDeps, "getApiBaseUrl" | "getSyncToken" | "realtimeClient">;
type PullOnlySessionDeps = SessionDeps & Pick<SyncAutoLoopDeps, "getSyncStore" | "pullOnce">;

export function replicaIO(deps: PullOnlySessionDeps, signal: AbortSignal): ReplicaIO {
  const current = deps.getSyncStore();
  function store() {
    if (!current) throw new Error("Sync store is not initialized.");
    return current;
  }
  return {
    dirty: async () => (await store().listDirtyEntries(1)).length > 0,
    blocked: async reason => (await store().listBlockedDirtyEntriesByReason(reason)).length > 0,
    async pull() {
      const cursor = await store().getCursor();
      await withIsolatedSession(deps, cursor, session => deps.pullOnce(session, "read-only"), {
        signal,
        cursorMismatchMessage: "This device's sync history no longer matches the remote vault. Move .synch/sync.sqlite aside, then run `synch vault connect --vault-id <id>` to rebuild this read-only replica's sync state.",
      });
    },
  };
}

/** Opens a socket for one operation without subscribing the automatic sync loop. */
export async function withIsolatedSession<T>(
  deps: SessionDeps,
  cursor: number,
  work: (session: SyncRealtimeSession) => Promise<T>,
  { signal, cursorMismatchMessage }: { signal: AbortSignal; cursorMismatchMessage?: string },
): Promise<T> {
  let sessionError: Error | null = null;
  const throwIfSessionFailed = () => {
    if (signal.aborted) throw new Error("Sync session was stopped.");
    if (sessionError) {
      throw sessionError;
    }
  };
  throwIfSessionFailed();
  const token = await deps.getSyncToken();
  throwIfSessionFailed();
  const session = await deps.realtimeClient.openSession(
    deps.getApiBaseUrl(),
    token,
    cursor,
    {
      onCursorAdvanced() {},
      onStorageStatusUpdated() {},
      onPolicyUpdated() {},
      onPresenceUpdated() {},
      onPresenceCleared() {},
      onPresenceAvailabilityChanged() {},
      onClose() {},
      onError(error) {
        sessionError ??= error;
      },
    },
    signal,
  );

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    session.close();
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    throwIfSessionFailed();
    if (cursor > session.serverCursor) throw cursorMismatch(cursorMismatchMessage);
    const result = await work(session);
    throwIfSessionFailed();
    return result;
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

export function cursorMismatch(
  message = "Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
) {
  return new SyncRealtimeError("cursor_ahead_of_server", message);
}
