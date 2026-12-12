import { staleStagedBlobReason, type BlobState } from "./model";

export type ExistingBlobForStage = {
	state: BlobState;
	sizeBytes: number;
	lastUploadedAt: number;
};

export type BlobStageDecision =
	| { kind: "sync_paused"; reason: string }
	| { kind: "rejected"; code: "file_too_large"; maxFileSizeBytes: number; sizeBytes: number }
	| { kind: "rejected"; code: "blob_already_live"; sizeBytes: number }
	| { kind: "rejected"; code: "blob_size_changed"; previousSizeBytes: number; sizeBytes: number }
	| { kind: "rejected"; code: "quota_exceeded"; storageLimitBytes: number; usedBytes: number; sizeBytes: number }
	| { kind: "staged"; storageDeltaBytes: number };

type StorageUsage = {
	storageUsedBytes: number;
	storageLimitBytes: number;
};

export function decideBlobStage(input: StorageUsage & {
	blobId: string;
	sizeBytes: number;
	now: number;
	staleAfterMs: number;
	existing: ExistingBlobForStage | null;
	isPinned: boolean;
	maxFileSizeBytes: number;
}): BlobStageDecision {
	if (
		// An unreferenced staged object is an unfinished upload, not evidence of
		// vault corruption. It can be retried without deleting any shared object.
		input.isPinned &&
		input.existing?.state === "staged" &&
		input.now - input.existing.lastUploadedAt >= input.staleAfterMs
	) {
		return {
			kind: "sync_paused",
			reason: staleStagedBlobReason(input.blobId),
		};
	}

	// A v2 file is one encrypted object. Retries still check the file limit
	// even when the object already has a physical reservation.
	const tooLarge = checkFileLimit(input.sizeBytes, input.maxFileSizeBytes);
	if (tooLarge) return tooLarge;

	// Only an unpublished upload can retry under the same key.
	if (input.existing && (input.isPinned || input.existing.state !== "staged")) {
		return {
			kind: "rejected",
			code: "blob_already_live",
			sizeBytes: input.sizeBytes,
		};
	}

	if (input.existing && input.existing.sizeBytes !== input.sizeBytes) {
		return {
			kind: "rejected",
			code: "blob_size_changed",
			previousSizeBytes: input.existing.sizeBytes,
			sizeBytes: input.sizeBytes,
		};
	}

	if (input.existing) return { kind: "staged", storageDeltaBytes: 0 };
	return reserveStorage(input.sizeBytes, input);
}

function checkFileLimit(sizeBytes: number, maxFileSizeBytes: number) {
	if (maxFileSizeBytes > 0 && sizeBytes > maxFileSizeBytes) {
		return { kind: "rejected", code: "file_too_large", maxFileSizeBytes, sizeBytes } as const;
	}
	return null;
}

function reserveStorage(sizeBytes: number, { storageUsedBytes, storageLimitBytes }: StorageUsage): BlobStageDecision {
	if (storageLimitBytes > 0 && storageUsedBytes + sizeBytes > storageLimitBytes) {
		return {
			kind: "rejected",
			code: "quota_exceeded",
			storageLimitBytes,
			sizeBytes,
			usedBytes: storageUsedBytes,
		};
	}
	return { kind: "staged", storageDeltaBytes: sizeBytes };
}
