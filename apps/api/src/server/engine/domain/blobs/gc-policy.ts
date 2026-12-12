import type { BlobState } from "./model";

/**
 * Default staged-blob grace period before a blob becomes collectable.
 * Deployment config may override this; the domain default keeps the
 * collectability contract in one place.
 */
export const DEFAULT_BLOB_GRACE_PERIOD_MS = 30 * 60 * 1000;
export const GC_BATCH_SIZE = 100;
export const GC_QUIET_MS = 30_000;
export const GC_CONTINUE_AFTER_MS = 1_000;
export const GC_POLICY_RECHECK_MS = 60 * 60_000;
export const GC_PRESSURE_WAIT_MS = 2_000;
export const GC_MAX_PRESSURE_PASSES = 8;

export type GcPassResult = "completed" | "busy" | "disabled";

export type BlobCollectionFacts = {
	state: BlobState;
	deleteAfter: number | null;
	hasCurrentReference: boolean;
	hasRetainedHistory: boolean;
};

export type BlobReferenceFacts = Pick<
	BlobCollectionFacts,
	"hasCurrentReference" | "hasRetainedHistory"
>;

export type BlobCollectionDecision =
	| { kind: "collectible" }
	| {
			kind: "retained";
			reason:
				| "live"
				| "deleting"
				| "grace_period"
				| "current_reference"
				| "retained_history"
				| "missing_deadline";
	  };

export type PendingDeleteDecision =
	| { kind: "mark_pending_delete"; deleteAfter: number }
	| {
			kind: "retain";
			reason: "staged" | "deleting" | "current_reference" | "retained_history";
	  };

export function decideBlobCollection(
	facts: BlobCollectionFacts,
	now: number,
): BlobCollectionDecision {
	if (facts.state === "deleting") return { kind: "retained", reason: "deleting" };
	if (facts.state !== "staged" && facts.state !== "pending_delete") {
		return { kind: "retained", reason: "live" };
	}
	if (facts.deleteAfter === null) {
		return { kind: "retained", reason: "missing_deadline" };
	}
	if (facts.deleteAfter > now) {
		return { kind: "retained", reason: "grace_period" };
	}
	const reason = pinReason(facts);
	if (reason) return { kind: "retained", reason };
	return { kind: "collectible" };
}

export function decidePendingDelete(
	facts: BlobCollectionFacts,
	now: number,
): PendingDeleteDecision {
	if (facts.state === "deleting") return { kind: "retain", reason: "deleting" };
	if (facts.state !== "live" && facts.state !== "pending_delete") {
		return { kind: "retain", reason: "staged" };
	}
	const reason = pinReason(facts);
	if (reason) return { kind: "retain", reason };

	return {
		kind: "mark_pending_delete",
		deleteAfter:
			facts.deleteAfter === null ? now : Math.min(facts.deleteAfter, now),
	};
}

/** Current entries and unexpired history pin ciphertext independently of staging. */
function pinReason(facts: BlobReferenceFacts) {
	if (facts.hasCurrentReference) return "current_reference";
	if (facts.hasRetainedHistory) return "retained_history";
	return null;
}

export function isBlobPinned(facts: BlobReferenceFacts): boolean {
	return pinReason(facts) !== null;
}
