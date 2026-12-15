import { revisionContent } from "../../domain/replication/projections";
import type {
	CurrentEntry,
	CommittedEntry,
	MutationHead,
} from "../../domain/replication/revision";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, lte, sql } from "drizzle-orm";
import { compareIds, idBatches } from "./id-batches";

import * as doSchema from "../../../db/do";
import type { DeletedEntryPageCursor, EntryStatePageCursor } from "../../domain/replication/types";
import type {
	DeletedEntry,
	EntryState,
} from "../../domain/replication/projections";
import type { CoordinatorStorageHandle } from "./storage-handle";

function stateFilter(since: number, target: number, after: EntryStatePageCursor | null, ids?: string[]) {
	const { entries } = doSchema;
	// Seek from the stronger lower bound. Bind the UUID through its column
	// encoder so SQLite compares both keys in the index's binary order.
	const lowerBound = after && after.updatedSeq > since
		? sql`(${entries.updatedSeq}, ${entries.entryId}) > (${after.updatedSeq}, ${sql.param(after.entryId, entries.entryId)})`
		: gt(entries.updatedSeq, since);
	return and(
		lowerBound,
		lte(entries.updatedSeq, target),
		ids && inArray(entries.entryId, ids),
	);
}

export class CoordinatorEntryStore {
	constructor(private readonly handle: CoordinatorStorageHandle) {}

	listEntryStates(
		sinceCursor: number,
		targetCursor: number,
		after: EntryStatePageCursor | null,
		limit: number,
		entryIds?: readonly string[],
	): EntryState[] {
		const { entries, blobs } = doSchema;
		const batches = entryIds ? idBatches(entryIds) : [undefined];
		const rows = batches.flatMap(ids => this.handle.db.select({
			entryId: entries.entryId,
			revision: entries.revision,
			blobId: entries.blobId,
			blobSize: blobs.sizeBytes,
			kind: blobs.kind,
			encryptedMetadata: entries.encryptedMetadata,
			deleted: entries.deleted,
			updatedSeq: entries.updatedSeq,
			updatedAt: entries.updatedAt,
		})
			.from(entries)
			.leftJoin(blobs, eq(entries.blobId, blobs.blobId))
			.where(stateFilter(sinceCursor, targetCursor, after, ids))
			.orderBy(asc(entries.updatedSeq), asc(entries.entryId))
			.limit(limit)
			.all());

		// Each batch can contribute at most one page. Merge before trimming so
		// the continuation is independent of the caller's ID order.
		if (batches.length > 1) {
			rows.sort((a, b) => a.updatedSeq - b.updatedSeq || compareIds(a.entryId, b.entryId));
			rows.length = Math.min(rows.length, limit);
		}
		return rows.map(({ kind, ...row }) => ({
			...row,
			...revisionContent(row.deleted ? null : row.blobId, kind, row.blobSize),
			blobSize: row.deleted ? null : row.blobSize,
			deleted: Boolean(row.deleted),
		}));
	}

	listDeletedEntries(
		before: DeletedEntryPageCursor | null,
		now: number,
		limit: number,
	): DeletedEntry[] {
		const { entries, entryVersions } = doSchema;
		return this.handle.db.select({
			entryId: entries.entryId,
			revision: entries.revision,
			encryptedMetadata: entries.encryptedMetadata,
			deletedAt: entries.updatedAt,
		})
			.from(entries)
			.where(and(
				sql`${entries.deleted} = 1`,
				gt(entries.revision, 0),
				before ? sql`(${entries.updatedAt}, ${entries.entryId}) <
					(${before.deletedAt}, ${sql.param(before.entryId, entries.entryId)})` : undefined,
				exists(this.handle.db.select({ id: entryVersions.entryId }).from(entryVersions).where(and(
					eq(entryVersions.entryId, entries.entryId),
					eq(entryVersions.opType, "upsert"),
					isNotNull(entryVersions.blobId),
					gt(entryVersions.expiresAt, now),
				))),
			))
			.orderBy(desc(entries.updatedAt), desc(entries.entryId))
			.limit(limit)
			.all();
	}

	readMutationHeads(entryIds: readonly string[]): MutationHead[] {
		const { entries } = doSchema;
		return idBatches(entryIds).flatMap(ids => this.handle.db.select({
			entryId: entries.entryId,
			revision: entries.revision,
			updatedSeq: entries.updatedSeq,
			lastMutationId: entries.lastMutationId,
		})
			.from(entries)
			.where(inArray(entries.entryId, ids))
			.all());
	}

	readEntry(entryId: string): CurrentEntry | null {
		const row = this.handle.db
			.select({
				entryId: doSchema.entries.entryId,
				revision: doSchema.entries.revision,
				blobId: doSchema.entries.blobId,
				encryptedMetadata: doSchema.entries.encryptedMetadata,
				deleted: doSchema.entries.deleted,
				updatedSeq: doSchema.entries.updatedSeq,
				lastMutationId: doSchema.entries.lastMutationId,
			})
			.from(doSchema.entries)
			.where(eq(doSchema.entries.entryId, entryId))
			.limit(1)
			.get();

		return row
			? {
					entryId: row.entryId,
					revision: Number(row.revision),
					blobId: row.blobId,
					encryptedMetadata: row.encryptedMetadata,
					deleted: Number(row.deleted) !== 0,
					updatedSeq: Number(row.updatedSeq),
					lastMutationId: row.lastMutationId,
				}
			: null;
	}
	upsertEntry(input: CommittedEntry): void {
		const { entryId, deleted, ...revision } = input;
		const values = { ...revision, deleted: deleted ? 1 : 0 };
		const saved = this.handle.db
			.insert(doSchema.entries)
			.values({ entryId, ...values })
			.onConflictDoUpdate({ target: doSchema.entries.entryId, set: values })
			.returning({ revision: doSchema.entries.revision }).get();
		if (saved?.revision !== input.revision) throw new Error("Could not persist entry revision");
	}
}
