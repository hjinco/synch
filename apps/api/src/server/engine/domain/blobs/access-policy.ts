import type { BlobReferenceFacts, BlobState } from "./model";

export type V2BlobFacts =
  | { state: Exclude<BlobState, "pending_delete">; deleteAfter: number | null }
  | { state: "pending_delete"; references: BlobReferenceFacts };

export type PublicationStatus = "already_live" | "available" | "missing_object" | "missing_row";

/** V2 exposes staged uploads. Only a retiring object needs a current entry
 * or unexpired history. Additional GC protections must never grant access. */
function visibleV2Blob(blob: V2BlobFacts): boolean {
  switch (blob.state) {
    case "live":
    case "staged":
      return true;
    case "pending_delete":
      return blob.references.hasCurrentReference || blob.references.hasRetainedHistory;
    default:
      // SQLite can contain a state introduced by a newer server.
      return false;
  }
}

/** The download handler fetches the object only after this decision. */
export function canReadV2Blob(blob: V2BlobFacts | null): boolean {
  return blob !== null && visibleV2Blob(blob);
}

/** A commit needs physical preflight and a fresh transactional check.
 * Missing objects and missing reservations require different client repairs. */
export function v2PublicationStatus(
  input: { exists: false } | { exists: true; blob: V2BlobFacts | null },
): PublicationStatus {
  if (!input.exists) return "missing_object";
  if (!input.blob) return "missing_row";
  if (input.blob.state === "live" && input.blob.deleteAfter === null) return "already_live";
  return visibleV2Blob(input.blob) ? "available" : "missing_object";
}
