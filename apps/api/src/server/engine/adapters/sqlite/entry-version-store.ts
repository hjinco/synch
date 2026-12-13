import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";
import type { EntryVersionCaptureReason } from "../../domain/replication/types";
import type { EntryVersionRecord } from "../../domain/replication/revision";
import { and, desc, eq, gt, inArray, isNotNull, lt, not, or, sql } from "drizzle-orm";

import { pageState } from "./blob-collectability";
import { currentBlobReference, lastHistoryExpiry } from "./blob-reference-facts";
import * as doSchema from "../../../db/do";
import type { EntryVersionPageCursor } from "../../domain/replication/types";
import type {
	EntryVersionSummary,
	RestoreSource,
} from "../../domain/replication/projections";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class CoordinatorEntryVersionStore {
	constructor(private readonly handle: CoordinatorStorageHandle) {}

	listEntryVersions(
		entryId: string,
		before: EntryVersionPageCursor | null,
		now: number,
		limit: number,
	): EntryVersionSummary[] {
		const versions = doSchema.entryVersions;
		return this.handle.db.select({
			versionId: versions.versionId,
			sourceRevision: versions.sourceRevision,
			op: versions.opType,
			blobId: versions.blobId,
			encryptedMetadata: versions.encryptedMetadata,
			reason: versions.reason,
			capturedAt: versions.capturedAt,
		})
			.from(versions)
			.where(and(
				eq(versions.entryId, entryId),
				gt(versions.expiresAt, now),
				before ? or(
					lt(versions.capturedAt, before.capturedAt),
					and(eq(versions.capturedAt, before.capturedAt), lt(versions.versionId, before.versionId)),
				) : undefined,
			))
			.orderBy(desc(versions.capturedAt), desc(versions.versionId))
			.limit(limit)
			.all()
			.map(row => ({
				...row,
				op: row.op as EntryVersionSummary["op"],
				reason: row.reason as EntryVersionCaptureReason,
			}));
	}

	readRestoreSource(
		entryId: string,
		versionId: string,
	): RestoreSource | null {
		const row = this.handle.db
			.select({
				sourceRevision: doSchema.entryVersions.sourceRevision,
				op: doSchema.entryVersions.opType,
				blobId: doSchema.entryVersions.blobId,
				expiresAt: doSchema.entryVersions.expiresAt,
			})
			.from(doSchema.entryVersions)
			.where(and(
				eq(doSchema.entryVersions.entryId, entryId),
				eq(doSchema.entryVersions.versionId, versionId),
			))
			.get();
		return row ? { ...row, op: row.op as RestoreSource["op"] } : null;
	}

	insertEntryVersion(input: EntryVersionRecord): boolean {
		const inserted = this.handle.db
			.insert(doSchema.entryVersions)
			.values({
				versionId: input.versionId,
				entryId: input.entryId,
				sourceRevision: input.sourceRevision,
				opType: input.opType,
				blobId: input.blobId,
				encryptedMetadata: input.encryptedMetadata,
				reason: input.reason,
				bucketStartMs: input.bucketStartMs,
				capturedAt: input.createdAt,
				expiresAt: input.expiresAt,
				createdByUserId: input.createdByUserId,
				createdByLocalVaultId: input.createdByLocalVaultId,
			})
			.onConflictDoNothing()
			.returning({ versionId: doSchema.entryVersions.versionId })
			.get();

		return inserted !== undefined;
	}
	hasRestorableHistory(entryId: string, now: number): boolean {
		return (
			this.handle.db
				.select({ found: sql<number>`1` })
				.from(doSchema.entryVersions)
				.where(
					and(
						eq(doSchema.entryVersions.entryId, entryId),
						eq(doSchema.entryVersions.opType, "upsert"),
						isNotNull(doSchema.entryVersions.blobId),
						gt(doSchema.entryVersions.expiresAt, now),
					),
				)
				.limit(1)
				.get() !== undefined
		);
	}
	purgeEntryVersions(entryId: string, now: number): void {
		// A previous GC pass may have deferred a shared blob to the expiry of
		// this entry. Recompute its deadline while the affected IDs are indexed.
		const { db } = this.handle;
		const { blobs, entryVersions } = doSchema;
		const affected = db.select({ id: entryVersions.blobId })
			.from(entryVersions)
			.where(and(eq(entryVersions.entryId, entryId), isNotNull(entryVersions.blobId)));
		db.update(blobs).set({
			state: "pending_delete",
			deleteAfter: sql`coalesce(${lastHistoryExpiry(now, entryId)}, ${now})`,
		}).where(and(
			inArray(blobs.blobId, affected),
			inArray(pageState, ["live", "pending_delete"]),
			not(currentBlobReference()),
		)).run();
		db.delete(entryVersions).where(eq(entryVersions.entryId, entryId)).run();
	}
	expireEntryVersions(now: number, limit = GC_BATCH_SIZE): void {
		this.handle.exec(
			`DELETE FROM entry_versions WHERE rowid IN (
				SELECT rowid FROM entry_versions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?
			)`, now, limit,
		);
	}
}
