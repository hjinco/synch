import type {
	CurrentEntry,
	CommittedEntry,
	MutationHead,
} from "../../domain/replication/revision";
import { and, asc, desc, eq, exists, gt, inArray, isNotNull, lt, lte, or, sql } from "drizzle-orm";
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
		return rows.map(row => ({
			...row,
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
				eq(entries.deleted, 1),
				gt(entries.revision, 0),
				before ? or(
					lt(entries.updatedAt, before.deletedAt),
					and(eq(entries.updatedAt, before.deletedAt), lt(entries.entryId, before.entryId)),
				) : undefined,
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
		this.handle.db
			.insert(doSchema.entries)
			.values({
				entryId: input.entryId,
				revision: input.revision,
				blobId: input.blobId,
				encryptedMetadata: input.encryptedMetadata,
				deleted: input.deleted ? 1 : 0,
				updatedSeq: input.updatedSeq,
				updatedAt: input.updatedAt,
				updatedByUserId: input.updatedByUserId,
				updatedByLocalVaultId: input.updatedByLocalVaultId,
				lastMutationId: input.lastMutationId,
			})
			.onConflictDoUpdate({
				target: doSchema.entries.entryId,
				set: {
					revision: input.revision,
					blobId: input.blobId,
					encryptedMetadata: input.encryptedMetadata,
					deleted: input.deleted ? 1 : 0,
					updatedSeq: input.updatedSeq,
					updatedAt: input.updatedAt,
					updatedByUserId: input.updatedByUserId,
					updatedByLocalVaultId: input.updatedByLocalVaultId,
					lastMutationId: input.lastMutationId,
				},
			})
			.run();
	}
}
