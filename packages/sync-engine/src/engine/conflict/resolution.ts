import type { ConflictAction, ConflictInput } from "../../contracts/conflict";

export function planConflict(input: ConflictInput): ConflictAction {
  if (input.kind === "unmerged") {
    return input.policy === "conflict-copy" && input.op === "upsert" ? "copy" : "discard";
  }
  const { pending, incoming } = input;
  if (pending.entryId !== incoming.entryId) return "merge";
  if (pending.op === "delete") {
    return incoming.deleted && pending.path === incoming.path ? "accept" : "merge";
  }
  // Matching metadata alone cannot prove that an editor has finished writing.
  return !incoming.deleted && pending.path === incoming.finalPath &&
    pending.hash !== null && pending.hash === incoming.hash ? "verify-file" : "merge";
}
