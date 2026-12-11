import type { EntryVersionCaptureReason } from "../../domain/replication/types";
import type { EntryVersionRecord } from "../../domain/replication/revision";
import { and, eq, gt, lte, isNotNull, sql } from "drizzle-orm";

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
		const rows = this.handle
			.exec<{
				version_id: string;
				source_revision: number;
				op_type: string;
				blob_id: string | null;
				encrypted_metadata: string;
				reason: string;
				captured_at: number;
			}>(
				`
				SELECT
					version_id,
					source_revision,
					op_type,
					blob_id,
					encrypted_metadata,
					reason,
					captured_at
				FROM entry_versions
				WHERE entry_id = ?
					AND expires_at > ?
					AND (
						? IS NULL
						OR captured_at < ?
						OR (captured_at = ? AND version_id < ?)
					)
				ORDER BY captured_at DESC, version_id DESC
				LIMIT ?
				`,
				entryId,
				now,
				before?.capturedAt ?? null,
				before?.capturedAt ?? null,
				before?.capturedAt ?? null,
				before?.versionId ?? null,
				limit,
			)
			.toArray();

		return rows.map((row) => ({
			versionId: row.version_id,
			sourceRevision: Number(row.source_revision),
			op: row.op_type as EntryVersionSummary["op"],
			blobId: row.blob_id,
			encryptedMetadata: row.encrypted_metadata,
			reason: row.reason as EntryVersionCaptureReason,
			capturedAt: Number(row.captured_at),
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
	listBlobIds(entryId: string): string[] {
		return this.handle.db
			.selectDistinct({ blobId: doSchema.entryVersions.blobId })
			.from(doSchema.entryVersions)
			.where(
				and(
					eq(doSchema.entryVersions.entryId, entryId),
					isNotNull(doSchema.entryVersions.blobId),
				),
			)
			.all()
			.flatMap((row) => (row.blobId === null ? [] : [row.blobId]));
	}
	deleteEntryVersions(entryId: string): void {
		this.handle.db
			.delete(doSchema.entryVersions)
			.where(eq(doSchema.entryVersions.entryId, entryId))
			.run();
	}
	expireEntryVersions(now: number): void {
		this.handle.db
			.delete(doSchema.entryVersions)
			.where(lte(doSchema.entryVersions.expiresAt, now))
			.run();
	}
}
