import type { EntryVersionCaptureReason } from "./types";

export type CurrentEntry = {
	entryId: string;
	revision: number;
	blobId: string | null;
	encryptedMetadata: string;
	deleted: boolean;
	updatedSeq: number;
	lastMutationId: string | null;
};

export type EntryVersionCapture = {
	entryId: string;
	sourceRevision: number;
	opType: "upsert" | "delete";
	blobId: string | null;
	encryptedMetadata: string;
	reason: EntryVersionCaptureReason;
	bucketStartMs: number | null;
	createdAt: number;
	expiresAt: number;
	createdByUserId: string;
	createdByLocalVaultId: string;
};
export type EntryVersionRecord = EntryVersionCapture & { versionId: string };

export type CommittedEntry = {
	entryId: string;
	revision: number;
	blobId: string | null;
	encryptedMetadata: string;
	deleted: boolean;
	updatedSeq: number;
	updatedAt: number;
	updatedByUserId: string;
	updatedByLocalVaultId: string;
	lastMutationId: string;
};
