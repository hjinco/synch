import type { CoordinatorStores } from "../ports/unit-of-work";
import { canReadV2Blob, type V2BlobFacts } from "../../domain/blobs/access-policy";

type Stores = Pick<CoordinatorStores, "blobReferences"> & {
	blobs: Pick<CoordinatorStores["blobs"], "readBlob">;
};

function v2BlobFacts(stores: Stores, id: string, now: number): V2BlobFacts | null {
	const blob = stores.blobs.readBlob(id);
	if (!blob || blob.kind !== "whole") return null;
	const { state } = blob;
	return state === "pending_delete"
		? { state, references: stores.blobReferences.read(id, now) }
		: { state, deleteAfter: blob.deleteAfter };
}

export function canReadBlob(stores: Stores, id: string, now: number): boolean {
	return canReadV2Blob(v2BlobFacts(stores, id, now));
}
