import type { SyncedEntryMetadata } from "../content/content";
import type { PendingMutationRow } from "../store/records";
import type { SyncConflictPolicy } from "./conflict-policy";

interface IncomingEntry {
  state: { entryId: string; deleted: boolean };
  metadata: SyncedEntryMetadata;
  finalPath: string | null;
  hash: string | null;
}

/** Matching metadata alone cannot prove that an editor has finished writing the file. */
export function comparePendingChange(
  pending: Pick<PendingMutationRow, "entryId" | "op">,
  metadata: SyncedEntryMetadata,
  incoming: IncomingEntry,
): "same-delete" | "verify-file" | "conflict" {
  if (pending.entryId !== incoming.state.entryId) return "conflict";
  if (pending.op === "delete") {
    return incoming.state.deleted && metadata.path === incoming.metadata.path ? "same-delete" : "conflict";
  }
  return !incoming.state.deleted && metadata.path === incoming.finalPath &&
    metadata.hash !== null && metadata.hash === incoming.hash ? "verify-file" : "conflict";
}

export function needsConflictCopy(policy: SyncConflictPolicy | undefined, op: PendingMutationRow["op"]) {
  return policy !== "prefer-remote" && op === "upsert";
}

/** A tombstone's historical path may now belong to a different entry. */
export function pendingPaths(deleted: boolean, destination?: string | null, existing?: string | null) {
  const paths = deleted ? [existing] : [destination, existing];
  return new Set(paths.filter((path): path is string => !!path));
}
