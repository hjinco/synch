import { and, eq, inArray, lte, sql } from "drizzle-orm";
import * as doSchema from "../../../db/do";
import type {
	BlobGcCandidate,
	BlobGcQueries,
	DeletionClaim,
} from "../../application/ports/blob-gc-queries";
import { decodeId, type StoredId } from "../../../db/do/uuid";
import { compareIds, idBatches } from "./id-batches";
import { pageState } from "./blob-collectability";
import { blobReferenceColumns, currentBlobReference, lastHistoryExpiry } from "./blob-reference-facts";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class CoordinatorBlobGcQueries implements BlobGcQueries {
	constructor(private readonly handle: CoordinatorStorageHandle) {}

	// Look up only the supplied page. The domain evaluates these facts once
	// for normal collection, retries and manual history removal.
	readCandidates(ids: readonly string[], now: number): BlobGcCandidate[] {
		const { blobs } = doSchema;
		return idBatches(ids).flatMap(batch => this.handle.db.select({
			blobId: blobs.blobId,
			state: blobs.state,
			deleteAfter: blobs.deleteAfter,
			...blobReferenceColumns(now),
		})
			.from(blobs)
			.where(inArray(blobs.blobId, batch))
			.all())
			.sort((a, b) => (a.deleteAfter ?? -Infinity) - (b.deleteAfter ?? -Infinity)
				|| compareIds(a.blobId, b.blobId))
			.map(row => ({
				blobId: row.blobId,
				state: row.state as BlobGcCandidate["state"],
				deleteAfter: row.deleteAfter,
				hasCurrentReference: Boolean(row.hasCurrentReference),
				hasRetainedHistory: Boolean(row.hasRetainedHistory),
			}));
	}

	// Index heads only. A protected head is moved out of the way by the next
	// bounded pass instead of scanning past arbitrary amounts of history.
	nextDeadline(now: number): number | null {
		const row = this.handle.exec<{ due: number | null }>(`
			SELECT min(deadline) AS due FROM (
				SELECT min(delete_after) AS deadline FROM blobs WHERE state = 'staged'
				UNION ALL SELECT min(delete_after) FROM blobs WHERE state = 'pending_delete'
				UNION ALL SELECT min(delete_after) FROM blobs WHERE state = 'deleting'
				UNION ALL SELECT min(expires_at) FROM entry_versions
			)`).one();
		return row.due === null ? null : Math.max(now, row.due);
	}

	dueBlobIds(now: number, limit: number, retryBefore: number) {
		// Merge three ordered (state, delete_after) index ranges. A failed
		// claim moves behind older work when its retry deadline advances.
		return this.handle.db.all<{ blob_id: StoredId }>(sql`
			SELECT blob_id, delete_after FROM blobs WHERE state = 'deleting' AND delete_after <= ${retryBefore}
			 UNION ALL
			 SELECT blob_id, delete_after FROM blobs WHERE state = 'pending_delete' AND delete_after <= ${now}
			 UNION ALL
			 SELECT blob_id, delete_after FROM blobs WHERE state = 'staged' AND delete_after <= ${now}
			 ORDER BY delete_after LIMIT ${limit}
		`).map(row => decodeId(row.blob_id));
	}

	deferProtected(ids: readonly string[], now: number) {
		const { blobs } = doSchema;
		// Replacing a current reference sets a new deadline. Otherwise wait for history expiry.
		for (const batch of idBatches(ids)) {
			this.handle.db.update(blobs).set({
				deleteAfter: sql`CASE
					WHEN ${currentBlobReference()} THEN NULL
					ELSE ${lastHistoryExpiry(now)}
				END`,
			}).where(and(
				inArray(blobs.blobId, batch),
				inArray(pageState, ["staged", "pending_delete"]),
				lte(blobs.deleteAfter, now),
			)).run();
		}
	}

	// The charge is frozen once a key enters deleting.
	claim(ids: readonly string[], retryAt: number) {
		const { blobs } = doSchema;
		for (const batch of idBatches(ids)) {
			this.handle.db.update(blobs)
				.set({ state: "deleting", deleteAfter: retryAt })
				.where(inArray(blobs.blobId, batch))
				.run();
		}
	}

	settle(claims: readonly DeletionClaim[]) {
		const { blobs } = doSchema;
		// Only legacy claims can be matched by logical ID and deleting state alone.
		const ids = claims.map(claim => {
			if (claim.generation !== null) throw new Error("Unsupported blob generation");
			return claim.blobId;
		});
		return idBatches(ids).flatMap(batch => this.handle.db.delete(blobs)
			.where(and(inArray(blobs.blobId, batch), eq(pageState, "deleting")))
			.returning({ blobId: blobs.blobId, sizeBytes: blobs.sizeBytes })
			.all());
	}
}
