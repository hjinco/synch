import { describe, expect, it } from "vitest";

import { decideV2BlobStage } from "./policy";

const baseInput = {
	blobId: "blob-1",
	sizeBytes: 100,
	now: 1_000,
	staleAfterMs: 100,
	existing: null,
	isPinned: false,
	storage: { storageUsedBytes: 500, storageLimitBytes: 1_000 },
	maxFileSizeBytes: 1_000,
};

describe("decideV2BlobStage", () => {
	it("pauses sync when a stale staged blob is still referenced", () => {
		const decision = decideV2BlobStage({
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
		expect(decideV2BlobStage({ ...baseInput, existing: { state: "staged", sizeBytes: 100, lastUploadedAt: 1 } }))
			.toEqual({ kind: "staged", storageDeltaBytes: 0 });
	});

	it("rejects a file over the configured maximum", () => {
		const decision = decideV2BlobStage({
			...baseInput,
			sizeBytes: 1_001,
		});

		expect(decision).toMatchObject({
			kind: "rejected",
			code: "file_too_large",
		});
	});

	it.each(["live", "pending_delete", "deleting"] as const)("rejects restaging a %s ID", state => {
		const decision = decideV2BlobStage({
			...baseInput,
			existing: { state, sizeBytes: 100, lastUploadedAt: 900 },
		});

		expect(decision).toMatchObject({ kind: "rejected", code: "blob_already_live" });
	});

	it("rechecks the file limit on retry after the vault quota drops below usage", () => {
		const retry = {
			...baseInput,
			existing: { state: "staged" as const, sizeBytes: 100, lastUploadedAt: 990 },
			storage: { ...baseInput.storage, storageLimitBytes: 400 },
		};
		expect(decideV2BlobStage({ ...retry, maxFileSizeBytes: 100 }))
			.toEqual({ kind: "staged", storageDeltaBytes: 0 });
		expect(decideV2BlobStage({ ...retry, maxFileSizeBytes: 99 }))
			.toEqual({ kind: "rejected", code: "file_too_large", sizeBytes: 100, maxFileSizeBytes: 99 });
	});

	it("enforces the vault quota even when the plan allows any file size", () => {
		const input = { ...baseInput, maxFileSizeBytes: 0 };
		expect(decideV2BlobStage({ ...input, sizeBytes: 500 })).toEqual({ kind: "staged", storageDeltaBytes: 500 });
		expect(decideV2BlobStage({ ...input, sizeBytes: 501 })).toEqual({
			kind: "rejected", code: "quota_exceeded", storageLimitBytes: 1_000, usedBytes: 500, sizeBytes: 501,
		});
	});

	it("applies the file cap even with unlimited quota", () => {
		const storage = { ...baseInput.storage, storageLimitBytes: 0 };
		expect(decideV2BlobStage({ ...baseInput, storage, sizeBytes: 1_001 }))
			.toMatchObject({ code: "file_too_large" });
		expect(decideV2BlobStage({ ...baseInput, storage, sizeBytes: 1_001, maxFileSizeBytes: 0 }))
			.toEqual({ kind: "staged", storageDeltaBytes: 1_001 });
	});

	it("rejects a new blob that exceeds the storage quota", () => {
		const decision = decideV2BlobStage({
			...baseInput,
			sizeBytes: 501,
		});

		expect(decision).toMatchObject({
			kind: "rejected",
			code: "quota_exceeded",
		});
	});
});
