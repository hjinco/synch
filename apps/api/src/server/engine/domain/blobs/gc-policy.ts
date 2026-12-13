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

export type BlobReferenceFacts = {
	hasCurrentReference: boolean;
	hasRetainedHistory: boolean;
};

export type BlobCollectionFacts = BlobReferenceFacts & {
	state: BlobState;
	deleteAfter: number | null;
};

type PinReason = "current_reference" | "retained_history";

/** Current entries and unexpired history pin ciphertext independently of staging. */
function pinReason(facts: BlobReferenceFacts): PinReason | null {
	if (facts.hasCurrentReference) return "current_reference";
	if (facts.hasRetainedHistory) return "retained_history";
	return null;
}

export function isBlobPinned(facts: BlobReferenceFacts): boolean {
	return pinReason(facts) !== null;
}

/** Only a retiring blob needs a reference lookup on the read path. */
export function blobReadPolicy(state: BlobState) {
	switch (state) {
		case "live":
		case "staged":
			return "allow";
		case "pending_delete":
			return "require_reference";
		case "deleting":
		default:
			// SQLite stores unconstrained text. A newer state may be unreadable.
			return "deny";
	}
}

export type BlobReferenceChange =
	| { kind: "attach" }
	| { kind: "release"; references: BlobReferenceFacts }
	| { kind: "request_deletion"; facts: BlobCollectionFacts };

type BlobReferenceDecision =
	| { kind: "update"; state: "live"; deleteAfter: null }
	| { kind: "update"; state: "pending_delete"; deleteAfter: number }
	| { kind: "retain"; reason: "staged" | "deleting" | "unknown_state" | PinReason };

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
				const reason = facts.state === "staged" || facts.state === "deleting"
					? facts.state : "unknown_state";
				return { kind: "retain", reason };
			}
			const reason = pinReason(facts);
			if (reason) return { kind: "retain", reason };
			return {
				kind: "update",
				state: "pending_delete",
				deleteAfter: Math.min(facts.deleteAfter ?? now, now),
			};
		}
	}
}

export type BlobCollectionDecision =
	| { kind: "collectible" }
	| {
			kind: "retained";
			reason: "live" | "deleting" | "grace_period" | "missing_deadline" | PinReason;
	  };

/** A retry cutoff only applies to previously claimed objects. Retrying a
 * delete requires the same reference check as the initial claim. */
export function decideBlobCollection(
	facts: BlobCollectionFacts,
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
	const reason = pinReason(facts);
	return reason ? { kind: "retained", reason } : { kind: "collectible" };
}
