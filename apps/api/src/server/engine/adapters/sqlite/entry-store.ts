import type {
	CurrentEntry,
	CommittedEntry,
} from "../../domain/replication/revision";
import { and, asc, count, desc, eq, exists, gt, inArray, isNotNull, lt, lte, or } from "drizzle-orm";
import { compareIds, idBatches } from "./id-batches";

import * as doSchema from "../../../db/do";
import type { DeletedEntryPageCursor, EntryStatePageCursor } from "../../domain/replication/types";
import type {
	DeletedEntry,
	EntryState,
} from "../../domain/replication/projections";
import type { CoordinatorStorageHandle } from "./storage-handle";

function stateFilter(since: number, target: number, ids?: string[]) {
	const { entries } = doSchema;
	return and(
		gt(entries.updatedSeq, since),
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
			.where(and(
				stateFilter(sinceCursor, targetCursor, ids),
				after ? or(
					gt(entries.updatedSeq, after.updatedSeq),
					and(eq(entries.updatedSeq, after.updatedSeq), gt(entries.entryId, after.entryId)),
				) : undefined,
			))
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

	countEntryStates(sinceCursor: number, targetCursor: number, entryIds?: readonly string[]): number {
		const batches = entryIds ? idBatches(entryIds) : [undefined];
		let total = 0;
		for (const ids of batches) {
			const row = this.handle.db.select({ total: count() })
				.from(doSchema.entries)
				.where(stateFilter(sinceCursor, targetCursor, ids))
				.get();
			total += row!.total;
		}
		return total;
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
