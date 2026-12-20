import { type SQL, and, eq, exists, gt, isNull, max, ne, not, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/sqlite-core";

import { blobs, entries, entryVersions, objectMembers, transfers } from "../../../db/do";

// Use the same predicates for a single UUID and a correlated blobs query.
// Drizzle binds UUID parameters through the column encoder and keeps outer
// references qualified inside these subqueries.
type BlobId = string | typeof blobs.blobId;
const query = new QueryBuilder();

export function currentBlobReference(id: BlobId = blobs.blobId) {
  return exists(
    query
      .select({ one: sql`1` })
      .from(entries)
      .where(eq(entries.blobId, id)),
  );
}

function unexpiredHistory(id: BlobId, now: number) {
  return and(eq(entryVersions.blobId, id), gt(entryVersions.expiresAt, now));
}

export function retainedBlobReference(now: number, id: BlobId = blobs.blobId) {
  return exists(
    query
      .select({ one: sql`1` })
      .from(entryVersions)
      .where(unexpiredHistory(id, now)),
  );
}

/** When purging an entry, ignore its versions before deleting their rows. */
export function lastHistoryExpiry(now: number, excludingEntryId?: string) {
  return query
    .select({ until: max(entryVersions.expiresAt) })
    .from(entryVersions)
    .where(
      and(
        unexpiredHistory(blobs.blobId, now),
        excludingEntryId === undefined ? undefined : ne(entryVersions.entryId, excludingEntryId),
      ),
    );
}

export function blobReferenceColumns(now: number) {
  return {
    hasCurrentReference: sql<number>`${currentBlobReference()}`,
    hasRetainedHistory: sql<number>`${retainedBlobReference(now)}`,
  };
}

export function incomingEdge() {
  return exists(
    query
      .select({ one: sql`1` })
      .from(objectMembers)
      .where(eq(objectMembers.childId, blobs.blobId)),
  );
}

export function outgoingEdge() {
  return exists(
    query
      .select({ one: sql`1` })
      .from(objectMembers)
      .where(eq(objectMembers.parentId, blobs.blobId)),
  );
}

export function activeTransfer(now: number) {
  // Match each partial index exactly. The writer slot is unique per root.
  const pinned = (direction: SQL) =>
    exists(
      query
        .select({ one: sql`1` })
        .from(transfers)
        .where(
          and(
            eq(transfers.rootId, blobs.blobId),
            direction,
            sql`${transfers.phase} IN ('open', 'sealed')`,
            gt(transfers.expiresAt, now),
          ),
        ),
    );
  return or(
    pinned(sql`${transfers.direction} = 'upload'`),
    pinned(sql`${transfers.direction} = 'read'`),
  )!;
}

export function noObjectPins(now: number) {
  return and(isNull(blobs.ioUntil), not(incomingEdge()), not(activeTransfer(now)));
}
