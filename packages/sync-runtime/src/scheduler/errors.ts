import { SyncRealtimeConnectionError, SyncRealtimeError } from "../remote/realtime/protocol";

export function isRealtimeConnectionError(error: unknown): boolean {
  return error instanceof SyncRealtimeConnectionError;
}

export function isCursorAheadOfServerError(error: unknown): error is SyncRealtimeError {
  return (
    error instanceof SyncRealtimeError && error.code === "cursor_ahead_of_server"
  );
}
