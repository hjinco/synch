type CheckpointInput =
  | { kind: "push"; current: number; accepted: readonly number[] }
  | { kind: "pull"; current: number; window: readonly number[]; deferred: readonly number[]; target: number | null };

// The caller supplies the durable cursor. A proposed cursor becomes durable
// only after the runtime successfully saves it.
export function checkpoint(input: CheckpointInput) {
  const { current } = input;
  if (input.kind === "push") {
    const cursor = getContiguousAcceptedCursor(current, input.accepted);
    return { cursor, needsPull: input.accepted.some(seq => seq > cursor) };
  }
  if (input.deferred.length) {
    const first = input.deferred.reduce((min, seq) => Math.min(min, seq));
    return { cursor: Math.max(current, first - 1), needsPull: true };
  }
  const cursor = input.target === null
    ? input.window.reduce((max, seq) => Math.max(max, seq), current)
    : Math.max(current, input.target);
  return { cursor, needsPull: false };
}

function getContiguousAcceptedCursor(
  currentCursor: number,
  acceptedCursors: readonly number[],
): number {
  if (acceptedCursors.length === 0) {
    return currentCursor;
  }

  const remaining = new Set(acceptedCursors);
  let cursor = currentCursor;
  while (remaining.delete(cursor + 1)) {
    cursor += 1;
  }
  return cursor;
}
