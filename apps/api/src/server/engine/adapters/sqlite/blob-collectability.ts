import type { SQL } from "drizzle-orm";
import { and, lte, not, sql } from "drizzle-orm";
import * as doSchema from "../../../db/do";
import { currentBlobReference, noObjectPins, retainedBlobReference } from "./blob-reference-facts";

// With a known page of keys, force point lookups. SQLite otherwise prefers
// the (state, delete_after) index and probes the entire overdue backlog.
// Unary + disqualifies only this term from index selection (state is TEXT).
export const pageState = sql`+${doSchema.blobs.state}`;

/** Pending-delete blob that GC can collect right now. */
export function collectiblePendingDelete(now: number): SQL {
  return and(
    sql`${doSchema.blobs.state} = 'pending_delete'`,
    lte(doSchema.blobs.deleteAfter, now),
    noObjectPins(now),
    not(currentBlobReference()),
    not(retainedBlobReference(now)),
  ) as SQL;
}
