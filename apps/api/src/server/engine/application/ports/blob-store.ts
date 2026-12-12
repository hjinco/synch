import type { BlobRow, BlobState } from "../../domain/blobs/model";
import type { BlobReferenceFacts } from "../../domain/blobs/gc-policy";
export interface BlobStore {
	readBlob(blobId: string): BlobRow | null;
	persistStage(
		blobId: string,
		input: { sizeBytes: number; now: number; deleteAfter: number },
	): void;
	updateState(
		blobId: string,
		state: BlobState,
		deleteAfter: number | null,
	): void;
	listStaleStagedBlobs(uploadedBefore: number, limit: number): BlobRow[];
}
export interface BlobReferenceStore {
	read(blobId: string, now: number): BlobReferenceFacts;
}
