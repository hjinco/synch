import { describe, expect, it } from "vitest";

import { decideBlobStage } from "./policy";

const baseInput = {
	blobId: "blob-1",
	sizeBytes: 100,
	now: 1_000,
	staleAfterMs: 100,
	existing: null,
	isPinned: false,
	storageUsedBytes: 500,
	storageLimitBytes: 1_000,
	maxFileSizeBytes: 1_000,
};

describe("decideBlobStage", () => {
	it("pauses sync when a stale staged blob is still referenced", () => {
		const decision = decideBlobStage({
			...baseInput,
			isPinned: true,
			existing: { state: "staged", sizeBytes: 100, lastUploadedAt: 1 },
		});

		expect(decision).toEqual({
			kind: "sync_paused",
			reason: "staged blob blob-1 remained staged for at least one hour",
		});
	});

	it("allows retrying an old unreferenced upload without double charging or pausing", () => {
		expect(decideBlobStage({ ...baseInput, existing: { state: "staged", sizeBytes: 100, lastUploadedAt: 1 } }))
			.toEqual({ kind: "staged", storageDeltaBytes: 0 });
	});

	it("rejects a file over the configured maximum", () => {
		const decision = decideBlobStage({
			...baseInput,
			sizeBytes: 1_001,
		});

		expect(decision).toMatchObject({
			kind: "rejected",
			code: "file_too_large",
		});
	});

	it.each(["live", "pending_delete", "deleting"] as const)("rejects restaging a %s ID", state => {
		const decision = decideBlobStage({
			...baseInput,
			existing: { state, sizeBytes: 100, lastUploadedAt: 900 },
		});

		expect(decision).toMatchObject({ kind: "rejected", code: "blob_already_live" });
	});

	it("rechecks the file limit on retry after the vault quota drops below usage", () => {
		const retry = {
			...baseInput,
			existing: { state: "staged" as const, sizeBytes: 100, lastUploadedAt: 990 },
			storageLimitBytes: 400,
		};
		expect(decideBlobStage({ ...retry, maxFileSizeBytes: 100 }))
			.toEqual({ kind: "staged", storageDeltaBytes: 0 });
		expect(decideBlobStage({ ...retry, maxFileSizeBytes: 99 }))
			.toEqual({ kind: "rejected", code: "file_too_large", sizeBytes: 100, maxFileSizeBytes: 99 });
	});

	it("rejects a new blob that exceeds the storage quota", () => {
		const decision = decideBlobStage({
			...baseInput,
			sizeBytes: 501,
		});

		expect(decision).toMatchObject({
			kind: "rejected",
			code: "quota_exceeded",
		});
	});
});
