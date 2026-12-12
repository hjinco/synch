import { replaceBlobReference } from "../blobs/references";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { EntryMutationDecision } from "../../domain/replication/entry-policy";

/** Execute one accepted transition in the batch transaction, then observe remaining references. */
export function persistMutation(
	stores: Pick<CoordinatorStores, "entries" | "versions" | "blobs" | "blobReferences">,
	{ entry, history, releasedBlobId }: Extract<EntryMutationDecision, { status: "apply" }>,
	newId: () => string,
): number | null {
	stores.entries.upsertEntry(entry);
	const expiry = history && stores.versions.insertEntryVersion({ ...history, versionId: newId() })
		? history.expiresAt : null;
	return replaceBlobReference(stores, releasedBlobId, entry.blobId, entry.updatedAt) ?? expiry;
}
