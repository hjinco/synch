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

export function decideBlobStage(input: {
	blobId: string;
	sizeBytes: number;
	now: number;
	staleAfterMs: number;
	existing: ExistingBlobForStage | null;
	isPinned: boolean;
	storageUsedBytes: number;
	storageLimitBytes: number;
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

	if (input.maxFileSizeBytes > 0 && input.sizeBytes > input.maxFileSizeBytes) {
		return {
			kind: "rejected",
			code: "file_too_large",
			maxFileSizeBytes: input.maxFileSizeBytes,
			sizeBytes: input.sizeBytes,
		};
	}

	if (input.existing && input.isPinned) {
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

	if (
		!input.existing &&
		input.storageLimitBytes > 0 &&
		input.storageUsedBytes + input.sizeBytes > input.storageLimitBytes
	) {
		return {
			kind: "rejected",
			code: "quota_exceeded",
			storageLimitBytes: input.storageLimitBytes,
			sizeBytes: input.sizeBytes,
			usedBytes: input.storageUsedBytes,
		};
	}

	return {
		kind: "staged",
		storageDeltaBytes: input.existing ? 0 : input.sizeBytes,
	};
}
