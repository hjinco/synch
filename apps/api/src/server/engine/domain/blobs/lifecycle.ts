import type { BlobReferenceFacts, BlobRow } from "./model";

/** The staging grace applies to unpublished v2 uploads, not released entries. */
export const DEFAULT_BLOB_GRACE_PERIOD_MS = 30 * 60 * 1000;

export type BlobLifecycleFacts = BlobReferenceFacts & Pick<BlobRow, "state" | "deleteAfter">;
export type BlobPinReason = "current_reference" | "retained_history";

/** Current entries and unexpired history pin ciphertext independently of staging. */
export function blobPinReason(facts: BlobReferenceFacts): BlobPinReason | null {
  if (facts.hasCurrentReference) return "current_reference";
  if (facts.hasRetainedHistory) return "retained_history";
  return null;
}

export function isBlobPinned(facts: BlobReferenceFacts): boolean {
  return blobPinReason(facts) !== null;
}

export type BlobReferenceChange =
  | { kind: "attach" }
  | { kind: "release"; references: BlobReferenceFacts }
  | { kind: "request_deletion"; facts: BlobLifecycleFacts };

type BlobReferenceDecision =
  | { kind: "update"; state: "live"; deleteAfter: null }
  | { kind: "update"; state: "pending_delete"; deleteAfter: number }
  | { kind: "retain"; reason: "staged" | "deleting" | "unknown_state" | BlobPinReason };

/** An accepted entry change has already checked the new object. Releasing
 * the last current reference starts retirement even if history still pins it.
 * An explicit delete request must preserve both kinds of reference. */
export function decideBlobReferenceChange(
  change: BlobReferenceChange,
  now: number,
): BlobReferenceDecision {
  switch (change.kind) {
    case "attach":
      return { kind: "update", state: "live", deleteAfter: null };
    case "release":
      return change.references.hasCurrentReference
        ? { kind: "retain", reason: "current_reference" }
        : { kind: "update", state: "pending_delete", deleteAfter: now };
    case "request_deletion": {
      const { facts } = change;
      if (facts.state !== "live" && facts.state !== "pending_delete") {
        const reason =
          facts.state === "staged" || facts.state === "deleting" ? facts.state : "unknown_state";
        return { kind: "retain", reason };
      }
      const reason = blobPinReason(facts);
      if (reason) return { kind: "retain", reason };
      return {
        kind: "update",
        state: "pending_delete",
        deleteAfter: Math.min(facts.deleteAfter ?? now, now),
      };
    }
  }
}
