import { replaceBlobReference } from "../blobs/lifecycle";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { EntryMutationDecision } from "../../domain/replication/entry-policy";

/** Execute one accepted transition in the batch transaction, then observe remaining references. */
export function persistMutation(
	stores: Pick<CoordinatorStores, "entries" | "versions" | "blobs" | "blobReferences">,
	{ entry, history, promoteWholeId, releasedBlobId }: Extract<EntryMutationDecision, { status: "apply" }>,
	newId: () => string,
): number | null {
	stores.entries.upsertEntry(entry);
	let expiry: number | null = null;
	if (history) {
		const inserted = stores.versions.insertEntryVersion({ ...history, versionId: newId() });
		// Only the automatic five-minute bucket may skip a capture.
		if (!inserted && history.reason !== "auto") throw new Error("Mandatory history capture failed");
		if (inserted) expiry = history.expiresAt;
	}
	return replaceBlobReference(stores, releasedBlobId, promoteWholeId, entry.updatedAt) ?? expiry;
}
