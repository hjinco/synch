import type { CoordinatorStores } from "../ports/unit-of-work";
import type { BlobGcQueries } from "../ports/blob-gc-queries";
import { decideBlobCollection, isBlobPinned } from "../../domain/blobs/gc-policy";
import { maintenanceRetryDelayMs } from "../../domain/vault-health/deadlines";

export function eligibleClaims(gc: BlobGcQueries, ids: readonly string[], now: number, retryBefore?: number) {
	const claims: string[] = [];
	for (const candidate of gc.readCandidates(ids, now)) {
		const { blobId, state, deleteAfter } = candidate;
		if (state === "deleting") {
			if (retryBefore === undefined || deleteAfter === null || deleteAfter > retryBefore) continue;
			if (isBlobPinned(candidate)) continue;
		} else if (decideBlobCollection(candidate, now).kind !== "collectible") continue;
		claims.push(blobId);
	}
	return claims;
}

/** Both operations run in synchronous transactions, separated by storage I/O. */
export function claimForDeletion(
	{ gc, maintenance }: Pick<CoordinatorStores, "gc" | "maintenance">,
	ids: readonly string[],
	now: number,
	retryBefore?: number,
): string[] {
	const claimed = eligibleClaims(gc, ids, now, retryBefore);
	const retryAt = now + maintenanceRetryDelayMs(1);
	gc.claim(claimed, retryAt);
	if (claimed.length !== ids.length) gc.deferProtected(ids, now);
	if (claimed.length) maintenance.enqueueEarlier("blob_gc", retryAt, now);
	return claimed;
}

/** Release only the bytes returned by deleting confirmed rows. */
export function settleDeletion(
	{ gc, state }: Pick<CoordinatorStores, "gc" | "state">,
	confirmed: readonly string[],
) {
	if (!confirmed.length) return [];
	const removed = gc.settle(confirmed);
	const bytes = removed.reduce((total, blob) => total + blob.sizeBytes, 0);
	if (bytes > 0) state.adjustStorageUsedBytes(-bytes);
	return removed;
}
