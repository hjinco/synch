import type { CoordinatorStores } from "../ports/unit-of-work";
import type { BlobGcQueries, DeletionClaim } from "../ports/blob-gc-queries";
import type { PhysicalObject } from "../../domain/blobs/model";
import { planBlobDeletion, type GcWindow } from "../../domain/gc/planner";
import { GC_EDGE_BUDGET } from "../../domain/gc/policy";
import { maintenanceRetryDelayMs } from "../../domain/vault-health/deadlines";

export class DeletionKeyError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
	}
}

export function eligibleClaims(gc: BlobGcQueries, ids: readonly string[], now: number, retryBefore?: number) {
	return planBlobDeletion(gc.readCandidates(ids, now), now, retryBefore).claims.map(row => row.blobId);
}

/** Both operations run in synchronous transactions, separated by storage I/O. */
export function claimForDeletion(
	{ gc, maintenance }: Pick<CoordinatorStores, "gc" | "maintenance">,
	ids: readonly string[],
	keyFor: (blobId: string, physical?: PhysicalObject) => string,
	now: number,
	window?: GcWindow,
): DeletionClaim[] {
	const cutoff = window?.cutoff ?? now;
	const { claims: claimed, deferred } = planBlobDeletion(gc.readCandidates(ids, cutoff), cutoff, window?.retryBefore);
	// Persist the scheduler's backoff before dispatch. A late failure has
	// nothing to write back to a new generation or a subsequent retry.
	const failures = claimed.some(row => row.kind !== "whole" && row.state === "deleting") ? gc.retryCount() : 0;
	const retryAt = now + maintenanceRetryDelayMs(failures + 1);
	gc.claim(claimed.map(row => row.blobId), retryAt);
	if (deferred.length) gc.deferProtected(deferred, cutoff);
	if (claimed.length) maintenance.enqueueEarlier("blob_gc", retryAt, now);

	const parents = claimed.filter(row => row.kind === "manifest" || row.kind === "page");
	const remaining = gc.detach(parents.map(row => row.blobId), GC_EDGE_BUDGET, cutoff, now);
	const ready: DeletionClaim[] = [];
	for (const { blobId, kind, storageGeneration: generation } of claimed) {
		if (remaining.has(blobId)) continue;
		try {
			if (kind === "whole") {
				ready.push({ blobId, storageKey: keyFor(blobId), generation: null });
			} else {
				if (!generation) throw new Error("Missing physical generation");
				ready.push({ blobId, storageKey: keyFor(blobId, { kind, generation }), generation });
			}
		} catch (error) {
			// Roll the claim back before repair handles a failed storage lookup.
			throw new DeletionKeyError(error);
		}
	}
	return ready;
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
