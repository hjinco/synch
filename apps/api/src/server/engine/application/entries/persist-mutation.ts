import { replaceBlobReference } from "../blobs/references";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { EntryMutationDecision } from "../../domain/replication/entry-policy";

/** Execute one accepted transition in the batch transaction, then observe remaining references. */
export function persistMutation(
	stores: Pick<CoordinatorStores, "entries" | "versions" | "blobs" | "blobReferences">,
	{ entry, history, releasedBlobId }: Extract<EntryMutationDecision, { status: "apply" }>,
	newId: () => string,
): void {
	stores.entries.upsertEntry(entry);
	if (history) stores.versions.insertEntryVersion({ ...history, versionId: newId() });
	replaceBlobReference(stores, releasedBlobId, entry.blobId, entry.updatedAt);
}
