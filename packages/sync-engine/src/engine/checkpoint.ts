import type { CheckpointInput } from "../contracts/checkpoint";
import { getContiguousAcceptedCursor } from "./push/cursor";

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
