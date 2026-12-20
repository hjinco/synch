import { replaceBlobReference } from "../blobs/lifecycle";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { BlobRow } from "../../domain/blobs/model";
import type { EntryMutationDecision } from "../../domain/replication/entry-policy";
import type { CommittedEntry } from "../../domain/replication/revision";

type Stores = Pick<CoordinatorStores, "entries" | "versions" | "blobs" | "blobReferences">;
type Change = Extract<EntryMutationDecision, { status: "apply" }>;

/** One synchronous transaction. Keep history and reference changes in request
 * order, but only the last metadata edit to a given head needs a physical write. */
export function createMutationBatch(
  stores: Stores,
  newId: () => string,
  entryIds: readonly string[],
) {
  const heads = new Map(
    stores.entries.readEntries(entryIds).map((entry) => [entry.entryId, entry]),
  );
  const pending = new Map<string, CommittedEntry>();
  const occupiedAutoBuckets = new Set<string>();
  const roots = new Map<string, BlobRow | null>();

  function readEntry(id: string) {
    return heads.get(id) ?? null;
  }

  const blobs = {
    readBlob(id: string) {
      if (!roots.has(id)) roots.set(id, stores.blobs.readBlob(id));
      return roots.get(id) ?? null;
    },
    updateState: stores.blobs.updateState.bind(stores.blobs),
  };
  const references = { blobs, blobReferences: stores.blobReferences };

  function persist({ entry, history, promoteWholeId, releasedBlobId }: Change): number | null {
    const { entryId } = entry;
    const current = heads.get(entryId);
    if (current && current.blobId === entry.blobId && current.deleted === entry.deleted) {
      pending.set(entryId, entry);
    } else {
      // SQL pin checks must immediately see a new, replaced or removed root.
      stores.entries.upsertEntry(entry);
      pending.delete(entryId);
    }
    heads.set(entryId, entry);

    let expiry: number | null = null;
    // Every sibling uses the same timestamp and automatic history bucket.
    if (history && (history.reason !== "auto" || !occupiedAutoBuckets.has(entryId))) {
      const inserted = stores.versions.insertEntryVersion({ ...history, versionId: newId() });
      if (history.reason === "auto") occupiedAutoBuckets.add(entryId);
      else if (!inserted) throw new Error("Mandatory history capture failed");
      if (inserted) expiry = history.expiresAt;
    }
    const deadline = replaceBlobReference(
      references,
      releasedBlobId,
      promoteWholeId,
      entry.updatedAt,
    );
    if (releasedBlobId) roots.delete(releasedBlobId);
    if (promoteWholeId) roots.delete(promoteWholeId);
    return deadline ?? expiry;
  }

  function flush() {
    for (const entry of pending.values()) stores.entries.updateMetadata(entry);
    pending.clear();
  }

  return { readEntry, references, persist, flush };
}
