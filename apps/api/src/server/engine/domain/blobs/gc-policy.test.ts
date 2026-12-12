import { describe, expect, it } from "vitest";

import {
	decideBlobCollection,
	decidePendingDelete,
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

	it("marks an unreferenced live blob pending delete immediately", () => {
		expect(
			decidePendingDelete(
				{
					state: "live",
					deleteAfter: 10,
					hasCurrentReference: false,
					hasRetainedHistory: false,
				},
				5,
			),
		).toEqual({ kind: "mark_pending_delete", deleteAfter: 5 });
	});

	it("does not mark staged or referenced blobs pending delete", () => {
		expect(
			decidePendingDelete(
				{
					state: "staged",
					deleteAfter: 10,
					hasCurrentReference: false,
					hasRetainedHistory: false,
				},
				5,
			),
		).toEqual({ kind: "retain", reason: "staged" });
		expect(
			decidePendingDelete(
				{
					state: "live",
					deleteAfter: null,
					hasCurrentReference: true,
					hasRetainedHistory: false,
				},
				5,
			),
		).toEqual({ kind: "retain", reason: "current_reference" });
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
