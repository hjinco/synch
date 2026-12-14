export type BlobState = "staged" | "live" | "pending_delete" | "deleting";

export const STAGED_BLOB_STALE_MS = 60 * 60 * 1000;

export type BlobReferenceFacts = {
	hasCurrentReference: boolean;
	hasRetainedHistory: boolean;
};

export type BlobRow = {
	blobId: string;
	state: BlobState;
	sizeBytes: number;
	createdAt: number;
	lastUploadedAt: number;
	deleteAfter: number | null;
};

const staleBlobPrefix = "staged blob ";

export function staleStagedBlobReason(blobId: string) {
	return `${staleBlobPrefix}${blobId} remained staged for at least one hour`;
}

export function isStaleStagedBlobReason(reason: string) {
	return reason.startsWith(staleBlobPrefix);
}
