import type { SyncTokenResponse } from "../remote/access/client";
import type { SyncRealtimeClient } from "../remote/realtime/client";
import { SyncRealtimeError, type SyncRealtimeSession } from "../remote/realtime/protocol";
import type { SyncCursorStore, SyncMutationStore } from "../store/ports";

interface PullOnlySessionDeps {
  getApiBaseUrl: () => string;
  getSyncToken: () => Promise<SyncTokenResponse>;
  getSyncStore: () => (SyncCursorStore & SyncMutationStore) | null;
  realtimeClient: Pick<SyncRealtimeClient, "openSession">;
  pullOnce: (session: SyncRealtimeSession, mode: "read-only") => Promise<unknown>;
}

/** The caller must stop automatic sync and wait for in-flight work first. */
export async function pullWithReadOnlySession(deps: PullOnlySessionDeps): Promise<void> {
  const store = deps.getSyncStore();
  if (!store) {
    throw new Error("Sync store is not initialized.");
  }

  const pendingMutations = await store.listDirtyEntries(1);
  if (pendingMutations.length > 0 ||
      (await store.listBlockedDirtyEntriesByReason("file_too_large")).length > 0 ||
      (await store.listBlockedDirtyEntriesByReason("incompatible_path")).length > 0) {
    throw new Error(
      "Pull-only sync requires a read-only replica with no pending local changes. Use a fresh backup directory or resolve the pending changes with `synch sync` first.",
    );
  }

  const cursor = await store.getCursor();
  await withIsolatedSession(deps, cursor, session => deps.pullOnce(session, "read-only"), {
    cursorMismatchMessage: "This device's sync history no longer matches the remote vault. Move .synch/sync.sqlite aside, then run `synch vault connect --vault-id <id>` to rebuild this read-only replica's sync state.",
  });
}

/** Opens a socket for one operation without subscribing the automatic sync loop. */
export async function withIsolatedSession<T>(
  deps: Pick<PullOnlySessionDeps, "getApiBaseUrl" | "getSyncToken" | "realtimeClient">,
  cursor: number,
  work: (session: SyncRealtimeSession) => Promise<T>,
  { signal, cursorMismatchMessage }: { signal?: AbortSignal; cursorMismatchMessage?: string } = {},
): Promise<T> {
  let sessionError: Error | null = null;
  const throwIfSessionFailed = () => {
    if (signal?.aborted) throw new Error("Sync session was stopped.");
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
  );

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    session.close();
  };
  signal?.addEventListener("abort", close, { once: true });
  try {
    throwIfSessionFailed();
    assertServerCursor(cursor, session.serverCursor, cursorMismatchMessage);
    const result = await work(session);
    throwIfSessionFailed();
    return result;
  } finally {
    signal?.removeEventListener("abort", close);
    close();
  }
}

export function assertServerCursor(
  cursor: number,
  serverCursor: number,
  message = "Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
): void {
  if (cursor > serverCursor) throw new SyncRealtimeError("cursor_ahead_of_server", message);
}
