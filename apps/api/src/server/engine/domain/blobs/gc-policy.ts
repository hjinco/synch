import { blobPinReason, type BlobLifecycleFacts, type BlobPinReason } from "./lifecycle";

export const V3_DELETE_GRACE_MS = 30 * 60_000;
export const GC_EDGE_BUDGET = 100;
export const GC_BATCH_SIZE = 100;
export const GC_QUIET_MS = 30_000;
export const GC_CONTINUE_AFTER_MS = 1_000;
export const GC_POLICY_RECHECK_MS = 60 * 60_000;
export const GC_PRESSURE_WAIT_MS = 2_000;
export const GC_MAX_PRESSURE_PASSES = 8;
const RECEIPT_GC_WINDOW_MS = 5 * 60_000;

// Receipts pin no objects. Batch only their cleanup wake-ups, never the
// expiry used for replay, and keep already expired pages eligible now.
export function receiptGcDeadline(expiresAt: number, now: number) {
  return expiresAt <= now
    ? now
    : Math.ceil(expiresAt / RECEIPT_GC_WINDOW_MS) * RECEIPT_GC_WINDOW_MS;
}

export type GcPassResult = "completed" | "busy" | "disabled";

export type BlobCollectionDecision =
  | { kind: "collectible" }
  | {
      kind: "retained";
      reason:
        | "live"
        | "deleting"
        | "grace_period"
        | "missing_deadline"
        | BlobPinReason
        | "incoming_edge"
        | "active_transfer"
        | "pending_write";
    };

/** A retry cutoff only applies to previously claimed objects. Retrying a
 * delete requires the same reference check as the initial claim. */
export function decideBlobCollection(
  facts: BlobLifecycleFacts & {
    hasIncomingEdge?: boolean;
    hasActiveTransfer?: boolean;
    ioUntil?: number | null;
  },
  now: number,
  retryBefore?: number,
): BlobCollectionDecision {
  if (facts.state === "deleting") {
    if (
      retryBefore === undefined ||
      facts.deleteAfter === null ||
      facts.deleteAfter > retryBefore
    ) {
      return { kind: "retained", reason: "deleting" };
    }
  } else {
    if (facts.state !== "staged" && facts.state !== "pending_delete") {
      return { kind: "retained", reason: "live" };
    }
    if (facts.deleteAfter === null) return { kind: "retained", reason: "missing_deadline" };
    if (facts.deleteAfter > now) return { kind: "retained", reason: "grace_period" };
  }
  if (facts.ioUntil != null) return { kind: "retained", reason: "pending_write" };
  if (facts.hasIncomingEdge) return { kind: "retained", reason: "incoming_edge" };
  if (facts.hasActiveTransfer) return { kind: "retained", reason: "active_transfer" };
  const reason = blobPinReason(facts);
  return reason ? { kind: "retained", reason } : { kind: "collectible" };
}
