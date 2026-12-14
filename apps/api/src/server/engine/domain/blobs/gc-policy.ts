import { blobPinReason, type BlobLifecycleFacts, type BlobPinReason } from "./lifecycle";

export const GC_BATCH_SIZE = 100;
export const GC_QUIET_MS = 30_000;
export const GC_CONTINUE_AFTER_MS = 1_000;
export const GC_POLICY_RECHECK_MS = 60 * 60_000;
export const GC_PRESSURE_WAIT_MS = 2_000;
export const GC_MAX_PRESSURE_PASSES = 8;

export type GcPassResult = "completed" | "busy" | "disabled";

export type BlobCollectionDecision =
	| { kind: "collectible" }
	| {
			kind: "retained";
			reason: "live" | "deleting" | "grace_period" | "missing_deadline" | BlobPinReason;
	  };

/** A retry cutoff only applies to previously claimed objects. Retrying a
 * delete requires the same reference check as the initial claim. */
export function decideBlobCollection(
	facts: BlobLifecycleFacts,
	now: number,
	retryBefore?: number,
): BlobCollectionDecision {
	if (facts.state === "deleting") {
		if (retryBefore === undefined || facts.deleteAfter === null || facts.deleteAfter > retryBefore) {
			return { kind: "retained", reason: "deleting" };
		}
	} else {
		if (facts.state !== "staged" && facts.state !== "pending_delete") {
			return { kind: "retained", reason: "live" };
		}
		if (facts.deleteAfter === null) return { kind: "retained", reason: "missing_deadline" };
		if (facts.deleteAfter > now) return { kind: "retained", reason: "grace_period" };
	}
	const reason = blobPinReason(facts);
	return reason ? { kind: "retained", reason } : { kind: "collectible" };
}
