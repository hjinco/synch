import { and, asc, eq } from "drizzle-orm";
import * as doSchema from "../../../db/do";
import type {
	BlobGcCandidate,
	BlobGcQueries,
} from "../../application/ports/blob-gc-queries";
import { blobIdIn, pageState } from "./blob-collectability";
import { blobReferenceColumns } from "./blob-reference-facts";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class CoordinatorBlobGcQueries implements BlobGcQueries {
	constructor(private readonly handle: CoordinatorStorageHandle) {}

	// Look up only the supplied page. The domain evaluates these facts once
	// for normal collection, retries and manual history removal.
	readCandidates(ids: readonly string[], now: number): BlobGcCandidate[] {
		if (!ids.length) return [];
		const { blobs } = doSchema;
		return this.handle.db.select({
			blobId: blobs.blobId,
			state: blobs.state,
			deleteAfter: blobs.deleteAfter,
			...blobReferenceColumns(now),
		})
			.from(blobs)
			.where(blobIdIn(ids))
			.orderBy(asc(blobs.deleteAfter), asc(blobs.blobId))
			.all()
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
		return this.handle.exec<{ blob_id: string }>(
			`SELECT blob_id, delete_after FROM blobs WHERE state = 'deleting' AND delete_after <= ?
			 UNION ALL
			 SELECT blob_id, delete_after FROM blobs WHERE state = 'pending_delete' AND delete_after <= ?
			 UNION ALL
			 SELECT blob_id, delete_after FROM blobs WHERE state = 'staged' AND delete_after <= ?
			 ORDER BY delete_after LIMIT ?`,
			retryBefore, now, now, limit,
		).toArray().map(row => row.blob_id);
	}

	deferProtected(ids: readonly string[], now: number) {
		if (!ids.length) return;
		// Replacing a current reference sets a new deadline. Otherwise wait for history expiry.
		this.handle.exec(`
			UPDATE blobs SET delete_after = CASE
				WHEN EXISTS (SELECT 1 FROM entries WHERE blob_id = blobs.blob_id) THEN NULL
				ELSE (SELECT max(expires_at) FROM entry_versions WHERE blob_id = blobs.blob_id)
			END
			WHERE blob_id IN (SELECT value FROM json_each(?))
				AND +state IN ('staged', 'pending_delete') AND delete_after <= ?`,
			JSON.stringify(ids), now,
		);
	}

	// The charge is frozen once a key enters deleting.
	claim(ids: readonly string[], retryAt: number) {
		if (!ids.length) return;
		this.handle.exec(`
			UPDATE blobs SET state = 'deleting', delete_after = ?
			WHERE blob_id IN (SELECT value FROM json_each(?))`,
			retryAt, JSON.stringify(ids),
		);
	}

	settle(ids: readonly string[]) {
		const { blobs } = doSchema;
		return this.handle.db.delete(blobs)
			.where(and(blobIdIn(ids), eq(pageState, "deleting")))
			.returning({ blobId: blobs.blobId, sizeBytes: blobs.sizeBytes })
			.all();
	}
}
