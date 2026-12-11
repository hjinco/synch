import type {
	CurrentEntry,
	CommittedEntry,
} from "../../domain/replication/revision";
import { eq } from "drizzle-orm";

import * as doSchema from "../../../db/do";
import type { DeletedEntryPageCursor, EntryStatePageCursor } from "../../domain/replication/types";
import type {
	DeletedEntry,
	EntryState,
} from "../../domain/replication/projections";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class CoordinatorEntryStore {
	constructor(private readonly handle: CoordinatorStorageHandle) {}

	listEntryStates(
		sinceCursor: number,
		targetCursor: number,
		after: EntryStatePageCursor | null,
		limit: number,
		entryIds?: readonly string[],
	): EntryState[] {
		const rows = this.handle
			.exec<{
				entry_id: string;
				revision: number;
				blob_id: string | null;
				blob_size: number | null;
				encrypted_metadata: string;
				deleted: number;
				updated_seq: number;
				updated_at: number;
			}>(
				`
				SELECT
					entry_id,
					revision,
					blob_id,
					encrypted_metadata,
					deleted,
					updated_seq,
					updated_at,
					(SELECT size_bytes FROM blobs WHERE blobs.blob_id = entries.blob_id) AS blob_size
				FROM entries
				WHERE updated_seq > ?
					AND updated_seq <= ?
					${entryIds ? "AND entry_id IN (SELECT value FROM json_each(?))" : ""}
					AND (
						? IS NULL
						OR updated_seq > ?
						OR (updated_seq = ? AND entry_id > ?)
					)
				ORDER BY updated_seq ASC, entry_id ASC
				LIMIT ?
				`,
				sinceCursor,
				targetCursor,
				...(entryIds ? [JSON.stringify(entryIds)] : []),
				after?.updatedSeq ?? null,
				after?.updatedSeq ?? null,
				after?.updatedSeq ?? null,
				after?.entryId ?? null,
				limit,
			)
			.toArray();

		return rows.map((row) => ({
			entryId: row.entry_id,
			revision: Number(row.revision),
			blobId: row.blob_id,
			blobSize: Number(row.deleted) !== 0 || row.blob_size === null ? null : Number(row.blob_size),
			encryptedMetadata: row.encrypted_metadata,
			deleted: Number(row.deleted) !== 0,
			updatedSeq: Number(row.updated_seq),
			updatedAt: Number(row.updated_at),
		}));
	}

	countEntryStates(sinceCursor: number, targetCursor: number, entryIds?: readonly string[]): number {
		const row = this.handle
			.exec<{ total: number }>(
				`
				SELECT COUNT(*) AS total
				FROM entries
				WHERE updated_seq > ?
					AND updated_seq <= ?
					${entryIds ? "AND entry_id IN (SELECT value FROM json_each(?))" : ""}
				`,
				sinceCursor,
				targetCursor,
				...(entryIds ? [JSON.stringify(entryIds)] : []),
			)
			.one();

		return Number(row.total);
	}

	listDeletedEntries(
		before: DeletedEntryPageCursor | null,
		now: number,
		limit: number,
	): DeletedEntry[] {
		const rows = this.handle
			.exec<{
				entry_id: string;
				revision: number;
				encrypted_metadata: string;
				deleted_at: number;
			}>(
				`
				SELECT
					entry_id,
					revision,
					encrypted_metadata,
					updated_at AS deleted_at
				FROM entries
				WHERE deleted = 1
					AND revision > 0
					AND (
						? IS NULL
						OR updated_at < ?
						OR (updated_at = ? AND entry_id < ?)
					)
					AND EXISTS (
						SELECT 1
						FROM entry_versions
						WHERE entry_versions.entry_id = entries.entry_id
							AND entry_versions.op_type = 'upsert'
							AND entry_versions.blob_id IS NOT NULL
							AND entry_versions.expires_at > ?
					)
				ORDER BY updated_at DESC, entry_id DESC
				LIMIT ?
				`,
				before?.deletedAt ?? null,
				before?.deletedAt ?? null,
				before?.deletedAt ?? null,
				before?.entryId ?? null,
				now,
				limit,
			)
			.toArray();

		return rows.map((row) => ({
			entryId: row.entry_id,
			revision: Number(row.revision),
			encryptedMetadata: row.encrypted_metadata,
			deletedAt: Number(row.deleted_at),
		}));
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
