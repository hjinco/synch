import { describe, expect, it } from "vitest";

import {
	decideBlobCollection,
	decideBlobReferenceChange,
	isBlobPinned,
} from "./gc-policy";

describe("blob GC policy", () => {
	it("retains live blobs even when they have no references", () => {
		expect(
			decideBlobCollection(
				{
					state: "live",
					deleteAfter: 1,
					hasCurrentReference: false,
					hasRetainedHistory: false,
				},
				2,
			),
		).toEqual({ kind: "retained", reason: "live" });
	});

	it("retains a staged blob until its grace period expires", () => {
		expect(
			decideBlobCollection(
				{
					state: "staged",
					deleteAfter: 3,
					hasCurrentReference: false,
					hasRetainedHistory: false,
				},
				2,
			),
		).toEqual({ kind: "retained", reason: "grace_period" });
	});

	it("retains expired blobs referenced by current state or history", () => {
		const base = {
			state: "pending_delete" as const,
			deleteAfter: 1,
			hasCurrentReference: false,
			hasRetainedHistory: false,
		};

		expect(
			decideBlobCollection({ ...base, hasCurrentReference: true }, 2),
		).toEqual({
			kind: "retained",
			reason: "current_reference",
		});
		expect(
			decideBlobCollection({ ...base, hasRetainedHistory: true }, 2),
		).toEqual({
			kind: "retained",
			reason: "retained_history",
		});
	});

	it("makes a committed reference live and clears any retirement deadline", () => {
		expect(decideBlobReferenceChange({ kind: "attach" }, 5)).toEqual({
			kind: "update", state: "live", deleteAfter: null,
		});
	});

	it.each([false, true])("preserves another current reference with history=%s", hasRetainedHistory => {
		const references = { hasCurrentReference: true, hasRetainedHistory };
		expect(decideBlobReferenceChange({ kind: "release", references }, 5)).toEqual({
			kind: "retain", reason: "current_reference",
		});
	});

	it("starts retirement on last release while history still protects reads and GC", () => {
		const references = { hasCurrentReference: false, hasRetainedHistory: true };
		expect(decideBlobReferenceChange({ kind: "release", references }, 5)).toEqual({
			kind: "update", state: "pending_delete", deleteAfter: 5,
		});
		const facts = { ...references, state: "pending_delete" as const, deleteAfter: 5 };
		expect(decideBlobReferenceChange({ kind: "request_deletion", facts }, 9)).toEqual({
			kind: "retain", reason: "retained_history",
		});
		expect(decideBlobCollection(facts, 9)).toEqual({ kind: "retained", reason: "retained_history" });
	});

	it.each([
		{ state: "live", deleteAfter: null, expected: 5 },
		{ state: "live", deleteAfter: 10, expected: 5 },
		{ state: "pending_delete", deleteAfter: 3, expected: 3 },
		{ state: "pending_delete", deleteAfter: 10, expected: 5 },
	] as const)("schedules explicit deletion without postponing existing work: %j", ({ state, deleteAfter, expected }) => {
		const facts = { state, deleteAfter, hasCurrentReference: false, hasRetainedHistory: false };
		expect(decideBlobReferenceChange({ kind: "request_deletion", facts }, 5)).toEqual({
			kind: "update", state: "pending_delete", deleteAfter: expected,
		});
	});

	it.each([
		{ state: "staged", hasCurrentReference: false, reason: "staged" },
		{ state: "deleting", hasCurrentReference: false, reason: "deleting" },
		{ state: "live", hasCurrentReference: true, reason: "current_reference" },
	] as const)("leaves protected objects alone on explicit deletion: %j", ({ state, hasCurrentReference, reason }) => {
		const facts = { state, deleteAfter: 10, hasCurrentReference, hasRetainedHistory: false };
		expect(decideBlobReferenceChange({ kind: "request_deletion", facts }, 5)).toEqual({
			kind: "retain", reason,
		});
	});

	it("only the retry cutoff admits a previously claimed object, and both pins still apply", () => {
		const facts = {
			state: "deleting" as const,
			deleteAfter: 10,
			hasCurrentReference: false,
			hasRetainedHistory: false,
		};
		expect(decideBlobCollection(facts, 11).kind).toBe("retained");
		expect(decideBlobCollection(facts, 11, 9).kind).toBe("retained");
		expect(decideBlobCollection(facts, 5, 10).kind).toBe("collectible");
		expect(decideBlobCollection({ ...facts, deleteAfter: null }, 11, 11).kind).toBe("retained");
		expect(decideBlobCollection({ ...facts, hasCurrentReference: true }, 11, 11).kind).toBe("retained");
		expect(decideBlobCollection({ ...facts, hasRetainedHistory: true }, 11, 11).kind).toBe("retained");
		for (const state of ["pending_delete", "staged"] as const) {
			expect(decideBlobCollection({ ...facts, state }, 5, 10).kind).toBe("retained");
		}
	});

	it.each([
		{ hasCurrentReference: false, hasRetainedHistory: false, pinned: false },
		{ hasCurrentReference: true, hasRetainedHistory: false, pinned: true },
		{ hasCurrentReference: false, hasRetainedHistory: true, pinned: true },
		{ hasCurrentReference: true, hasRetainedHistory: true, pinned: true },
	])("pins ciphertext according to references: %j", ({ pinned, ...facts }) => {
		expect(isBlobPinned(facts)).toBe(pinned);
	});
});
