import type { ListStates } from "./types";

export class EntrySyncRequestError extends Error {
  constructor(
    readonly code: "cursor_ahead_of_server" | "invalid_cursor_range",
    message: string,
  ) {
    super(message);
    this.name = "EntrySyncRequestError";
  }
}

export function checkCursor(cursor: number, currentCursor: number): void {
  if (cursor > currentCursor) {
    throw new EntrySyncRequestError(
      "cursor_ahead_of_server",
      "Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
    );
  }
}

export function validateCursorRange(
  input: ListStates,
  targetCursor: number,
  currentCursor: number,
): void {
  checkCursor(input.sinceCursor, currentCursor);
  if (targetCursor < input.sinceCursor || targetCursor > currentCursor) {
    throw new EntrySyncRequestError(
      "invalid_cursor_range",
      `Entry-state cursor range must satisfy sinceCursor <= targetCursor <= currentCursor (${input.sinceCursor} <= ${targetCursor} <= ${currentCursor}).`,
    );
  }

  if (
    input.after !== null &&
    (input.after.updatedSeq <= input.sinceCursor || input.after.updatedSeq > targetCursor)
  ) {
    throw new EntrySyncRequestError(
      "invalid_cursor_range",
      `Entry-state page cursor ${input.after.updatedSeq} must be within (${input.sinceCursor}, ${targetCursor}].`,
    );
  }
}

export function pageWindow<T>(rows: T[], limit: number) {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { hasMore, page, continuation: hasMore ? page.at(-1) : undefined };
}
