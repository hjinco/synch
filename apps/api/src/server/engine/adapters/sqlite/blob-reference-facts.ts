import { and, eq, exists, gt, max, ne, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/sqlite-core";

import { blobs, entries, entryVersions } from "../../../db/do";
import type { BlobReferenceFacts } from "../../domain/blobs/gc-policy";
import type { CoordinatorDb } from "./storage-handle";

// Use the same predicates for a single UUID and a correlated blobs query.
// Drizzle binds UUID parameters through the column encoder and keeps outer
// references qualified inside these subqueries.
type BlobId = string | typeof blobs.blobId;
const query = new QueryBuilder();

export function currentBlobReference(id: BlobId = blobs.blobId) {
	return exists(
		query.select({ one: sql`1` }).from(entries).where(eq(entries.blobId, id)),
	);
}

function unexpiredHistory(id: BlobId, now: number) {
	return and(eq(entryVersions.blobId, id), gt(entryVersions.expiresAt, now));
}

export function retainedBlobReference(now: number, id: BlobId = blobs.blobId) {
	return exists(
		query.select({ one: sql`1` }).from(entryVersions).where(unexpiredHistory(id, now)),
	);
}

/** When purging an entry, ignore its versions before deleting their rows. */
export function lastHistoryExpiry(now: number, excludingEntryId?: string) {
	return query.select({ until: max(entryVersions.expiresAt) })
		.from(entryVersions)
		.where(and(
			unexpiredHistory(blobs.blobId, now),
			excludingEntryId === undefined ? undefined : ne(entryVersions.entryId, excludingEntryId),
		));
}

/** Both existence checks must see the same transaction snapshot. */
export function readBlobReferenceFacts(
	db: Pick<CoordinatorDb, "get">,
	blobId: string,
	now: number,
): BlobReferenceFacts {
	const row = db.get<{ currentRef: number; historyRef: number }>(sql`
		SELECT ${currentBlobReference(blobId)} AS currentRef,
		       ${retainedBlobReference(now, blobId)} AS historyRef
	`);
	return {
		hasCurrentReference: Boolean(row.currentRef),
		hasRetainedHistory: Boolean(row.historyRef),
	};
}

export function blobReferenceColumns(now: number) {
	return {
		hasCurrentReference: sql<number>`${currentBlobReference()}`,
		hasRetainedHistory: sql<number>`${retainedBlobReference(now)}`,
	};
}
