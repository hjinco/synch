import type { BlobOperationLocks } from "./operation-locks";
import type { CoordinatorStores } from "../ports/unit-of-work";
import {
	decideBlobReferenceChange,
	type BlobReferenceChange,
} from "../../domain/blobs/gc-policy";
import {
	canReadV2Blob,
	v2PublicationStatus,
	type PublicationStatus,
	type V2BlobFacts,
} from "../../domain/blobs/access-policy";
import type { CommitResult, Mutation } from "../../domain/replication/types";

type Stores = Pick<CoordinatorStores, "blobs" | "blobReferences">;

export type CommitReferenceDependencies = {
	blobLocks: BlobOperationLocks;
	blobExists: (vaultId: string, blobId: string) => Promise<boolean>;
};

type CheckReference = (
	mutation: Mutation,
	stores: Stores,
	now: number,
) => PublicationStatus;

function referencedBlobId(mutation: Mutation) {
	return mutation.op === "upsert" ? mutation.blobId : null;
}

/** Protect preflight from restaging. GC skips those IDs, but a purge can
 * still remove history before the transaction checks the reference. */
export function withCommitReferences(
	{ blobLocks, blobExists }: CommitReferenceDependencies,
	vaultId: string,
	mutations: readonly Mutation[],
	commit: (check: CheckReference) => CommitResult,
): Promise<CommitResult> {
	const ids = new Set<string>();
	for (const mutation of mutations) {
		const id = referencedBlobId(mutation);
		if (id) ids.add(id);
	}
	return blobLocks.run(ids, async () => {
		const missing = new Set<string>();
		await Promise.all(Array.from(ids, async (id) => {
			if (!(await blobExists(vaultId, id))) missing.add(id);
		}));
		return commit((mutation, stores, now) => {
			const id = referencedBlobId(mutation);
			if (!id) return "available";
			// History may have been purged while object preflight was in flight.
			return v2PublicationStatus(missing.has(id)
				? { exists: false }
				: { exists: true, blob: v2BlobFacts(stores, id, now) });
		});
	});
}

function v2BlobFacts(stores: Stores, id: string, now: number): V2BlobFacts | null {
	const blob = stores.blobs.readBlob(id);
	if (!blob) return null;
	const { state } = blob;
	return state === "pending_delete"
		? { state, references: stores.blobReferences.read(id, now) }
		: { state };
}

export function canReadBlob(stores: Stores, id: string, now: number): boolean {
	return canReadV2Blob(v2BlobFacts(stores, id, now));
}

function applyReferenceChange(
	stores: Stores,
	blobId: string,
	change: BlobReferenceChange,
	now: number,
): number | null {
	const decision = decideBlobReferenceChange(change, now);
	if (decision.kind === "retain") return null;
	stores.blobs.updateState(blobId, decision.state, decision.deleteAfter);
	return decision.deleteAfter;
}

/** Called after the current entry has been written in the same transaction. */
export function replaceBlobReference(
	stores: Stores,
	releasedBlobId: string | null,
	nextBlobId: string | null,
	now: number,
): number | null {
	if (nextBlobId) applyReferenceChange(stores, nextBlobId, { kind: "attach" }, now);
	if (!releasedBlobId) return null;
	return applyReferenceChange(stores, releasedBlobId, {
		kind: "release",
		references: stores.blobReferences.read(releasedBlobId, now),
	}, now);
}

export function enqueueBlobDeletion(
	stores: Stores & Pick<CoordinatorStores, "maintenance">,
	blobId: string,
	now: number,
) {
	const blob = stores.blobs.readBlob(blobId);
	if (!blob) return;
	const deadline = applyReferenceChange(stores, blobId, {
		kind: "request_deletion",
		facts: { ...blob, ...stores.blobReferences.read(blobId, now) },
	}, now);
	if (deadline !== null) stores.maintenance.enqueueEarlier("blob_gc", now, now);
}
