import type { CoordinatorStores } from "../ports/unit-of-work";
import {
  canReadV2Blob,
  v2PublicationStatus,
  type PublicationStatus,
  type V2BlobFacts,
} from "../../domain/blobs/access-policy";
import type { Mutation } from "../../domain/replication/types";

type Stores = Pick<CoordinatorStores, "blobReferences"> & {
  blobs: Pick<CoordinatorStores["blobs"], "readBlob">;
};

export type BlobExists = (vaultId: string, blobId: string) => Promise<boolean>;

export type CheckReference = (mutation: Mutation, stores: Stores, now: number) => PublicationStatus;

function referencedBlobId(mutation: Mutation) {
  return mutation.op === "upsert" ? mutation.blobId : null;
}

export function commitBlobIds(mutations: readonly Mutation[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const mutation of mutations) {
    const id = referencedBlobId(mutation);
    if (id) ids.add(id);
  }
  return ids;
}

/** Hold the blob locks through the transaction. GC skips those IDs, but
 * a purge can still remove history while object preflight is in flight. */
export async function preflightCommitReferences(
  blobExists: BlobExists,
  vaultId: string,
  ids: ReadonlySet<string>,
): Promise<CheckReference> {
  const missing = new Set<string>();
  await Promise.all(
    Array.from(ids, async (id) => {
      if (!(await blobExists(vaultId, id))) missing.add(id);
    }),
  );
  return (mutation, stores, now) => {
    const id = referencedBlobId(mutation);
    if (!id) return "available";
    if (!ids.has(id)) throw new Error("commit reference was not checked");
    return v2PublicationStatus(
      missing.has(id) ? { exists: false } : { exists: true, blob: v2BlobFacts(stores, id, now) },
    );
  };
}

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
