import { expect, it } from "bun:test";
import { gcWindow, planBlobDeletion, type BlobGcCandidate } from "./planner";

function candidate(blobId: string, overrides: Partial<BlobGcCandidate> = {}): BlobGcCandidate {
	return {
		blobId, kind: "whole", storageGeneration: null, state: "staged", deleteAfter: 100,
		ioUntil: null, hasIncomingEdge: false, hasActiveTransfer: false,
		hasCurrentReference: false, hasRetainedHistory: false, ...overrides,
	};
}

it("produces the same plan in deadline and ID order without mutating the input", () => {
	const rows = Object.freeze([
		candidate("b"), candidate("d", { hasActiveTransfer: true }), candidate("a"),
		candidate("e", { deleteAfter: 99 }), candidate("c", { hasIncomingEdge: true }),
	]);
	const plan = planBlobDeletion(rows, 100);
	expect(plan.claims.map(row => row.blobId)).toEqual(["e", "a", "b"]);
	expect(plan.deferred).toEqual(["c", "d"]);
	expect(planBlobDeletion(rows.toReversed(), 100)).toEqual(plan);
});

it.each(["idle", "pressure", "manual"] as const)("limits %s retries without bypassing pins or grace", trigger => {
	const { cutoff, retryBefore } = gcWindow(trigger, 100);
	const retry = candidate("retry", { state: "deleting", deleteAfter: 101 });
	const rows = [
		candidate("grace", { deleteAfter: 101 }), retry, candidate("due"),
		{ ...retry, blobId: "write", ioUntil: 99 }, { ...retry, blobId: "history", hasRetainedHistory: true },
		{ ...retry, blobId: "current", hasCurrentReference: true },
	];
	const plan = planBlobDeletion(rows, cutoff, retryBefore);
	expect(plan.claims.map(row => row.blobId)).toEqual(trigger === "manual" ? ["due", "retry"] : ["due"]);
});
