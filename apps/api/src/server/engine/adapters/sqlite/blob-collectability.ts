import type { SQL } from "drizzle-orm";
import { and, eq, lte, not, sql } from "drizzle-orm";
import * as doSchema from "../../../db/do";
import {
	currentBlobReference,
	retainedBlobReference,
} from "./blob-reference-facts";

/** One JSON bind keeps a full GC batch under the Durable Object parameter limit. */
export function blobIdIn(blobIds: readonly string[]): SQL {
	return sql`${doSchema.blobs.blobId} IN (SELECT value FROM json_each(${JSON.stringify(blobIds)}))`;
}

// With a known page of keys, force point lookups. SQLite otherwise prefers
// the (state, delete_after) index and probes the entire overdue backlog.
// Unary + disqualifies only this term from index selection (state is TEXT).
export const pageState = sql`+${doSchema.blobs.state}`;

/** Pending-delete blob that GC can collect right now. */
export function collectiblePendingDelete(now: number): SQL {
	return and(
		eq(doSchema.blobs.state, "pending_delete"),
		lte(doSchema.blobs.deleteAfter, now),
		not(currentBlobReference()),
		not(retainedBlobReference(now)),
	) as SQL;
}
