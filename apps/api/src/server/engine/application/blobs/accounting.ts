import type { CoordinatorStores } from "../ports/unit-of-work";
import type { BlobGcQueries, DeletionClaim } from "../ports/blob-gc-queries";
import { decideBlobCollection } from "../../domain/blobs/gc-policy";
import { maintenanceRetryDelayMs } from "../../domain/vault-health/deadlines";

export class DeletionKeyError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

export function eligibleClaims(gc: BlobGcQueries, ids: readonly string[], now: number, retryBefore?: number) {
	const claims: string[] = [];
	for (const candidate of gc.readCandidates(ids, now)) {
		if (decideBlobCollection(candidate, now, retryBefore).kind === "collectible") {
			claims.push(candidate.blobId);
		}
	}
	return claims;
}

/** Both operations run in synchronous transactions, separated by storage I/O. */
export function claimForDeletion(
	{ gc, maintenance }: Pick<CoordinatorStores, "gc" | "maintenance">,
	ids: readonly string[],
	keyFor: (blobId: string) => string,
	now: number,
	retryBefore?: number,
): DeletionClaim[] {
	const claimed = eligibleClaims(gc, ids, now, retryBefore);
	const retryAt = now + maintenanceRetryDelayMs(1);
	gc.claim(claimed, retryAt);
	if (claimed.length !== ids.length) gc.deferProtected(ids, now);
	if (claimed.length) maintenance.enqueueEarlier("blob_gc", retryAt, now);
	return claimed.map(blobId => {
		try {
			return { blobId, storageKey: keyFor(blobId), generation: null };
		} catch (error) {
			// Roll the claim back before repair handles a failed storage lookup.
			throw new DeletionKeyError(error);
		}
	});
}

/** Release only the bytes returned by deleting confirmed rows. */
export function settleDeletion(
	{ gc, state }: Pick<CoordinatorStores, "gc" | "state">,
	confirmed: readonly DeletionClaim[],
) {
	if (!confirmed.length) return [];
	const removed = gc.settle(confirmed);
	const bytes = removed.reduce((total, blob) => total + blob.sizeBytes, 0);
	if (bytes > 0) state.adjustStorageUsedBytes(-bytes);
	return removed;
}
