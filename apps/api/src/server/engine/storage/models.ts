import type { BlobLifecycleState } from "../blobs/policy";
import type { EntryVersionCaptureReason } from "../entries/entry-policy";
import type { DeletedEntries, EntryStates, EntryVersions } from "../entries/types";

export type EntryVersionReason = EntryVersionCaptureReason;
export type EntryVersionSummary = EntryVersions["versions"][number];
export type RestoreSource = Pick<EntryVersionSummary, "sourceRevision" | "op" | "blobId">;
export type EntryState = EntryStates["entries"][number];
export type DeletedEntry = DeletedEntries["entries"][number];

export type BlobState = BlobLifecycleState;

export type BlobRow = {
	blobId: string;
	state: BlobState;
	sizeBytes: number;
	createdAt: number;
	lastUploadedAt: number;
	deleteAfter: number | null;
};
