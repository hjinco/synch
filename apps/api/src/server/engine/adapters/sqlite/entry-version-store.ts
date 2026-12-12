import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";
import type { EntryVersionCaptureReason } from "../../domain/replication/types";
import type { EntryVersionRecord } from "../../domain/replication/revision";
import { and, desc, eq, gt, isNotNull, lt, or, sql } from "drizzle-orm";

import { encodeId } from "../../../db/do/uuid";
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
		const storedId = encodeId(entryId);
		this.handle.exec(
			`UPDATE blobs SET state = 'pending_delete', delete_after = coalesce((
				SELECT max(expires_at) FROM entry_versions
				WHERE blob_id = blobs.blob_id AND entry_id <> ? AND expires_at > ?
			 ), ?)
			 WHERE blob_id IN (SELECT blob_id FROM entry_versions WHERE entry_id = ? AND blob_id IS NOT NULL)
			   AND +state IN ('live', 'pending_delete')
			   AND NOT EXISTS (SELECT 1 FROM entries WHERE blob_id = blobs.blob_id)`,
			storedId, now, now, storedId,
		);
		this.handle.db
			.delete(doSchema.entryVersions)
			.where(eq(doSchema.entryVersions.entryId, entryId))
			.run();
	}
	expireEntryVersions(now: number, limit = GC_BATCH_SIZE): void {
		this.handle.exec(
			`DELETE FROM entry_versions WHERE rowid IN (
				SELECT rowid FROM entry_versions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?
			)`, now, limit,
		);
	}
}
