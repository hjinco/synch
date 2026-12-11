import { and, asc, eq, lte } from "drizzle-orm";
import * as doSchema from "../../../db/do";
import type { BlobStore } from "../../application/ports/blob-store";
import type { BlobRow, BlobState } from "../../domain/blobs/model";
import { blobIdIn, collectibleBlob } from "./blob-collectability";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class CoordinatorBlobStore implements BlobStore {
	constructor(private readonly handle: CoordinatorStorageHandle) {}
	readBlob(blobId: string): BlobRow | null {
		const row = this.handle.db
			.select()
			.from(doSchema.blobs)
			.where(eq(doSchema.blobs.blobId, blobId))
			.get();
		return row ? toBlobRow(row) : null;
	}
	persistStage(
		blobId: string,
		input: { sizeBytes: number; now: number; deleteAfter: number },
	): void {
		this.handle.db
			.insert(doSchema.blobs)
			.values({
				blobId,
				state: "staged",
				sizeBytes: input.sizeBytes,
				createdAt: input.now,
				lastUploadedAt: input.now,
				deleteAfter: input.deleteAfter,
			})
			.onConflictDoUpdate({
				target: doSchema.blobs.blobId,
				set: {
					state: "staged",
					lastUploadedAt: input.now,
					deleteAfter: input.deleteAfter,
				},
			})
			.run();
	}
	updateState(
		blobId: string,
		state: BlobState,
		deleteAfter: number | null,
	): void {
		this.handle.db
			.update(doSchema.blobs)
			.set({ state, deleteAfter })
			.where(eq(doSchema.blobs.blobId, blobId))
			.run();
	}
	deleteBlobRecord(blobId: string, expectedState?: BlobState): BlobRow[] {
		return this.handle.db
			.delete(doSchema.blobs)
			.where(
				and(
					eq(doSchema.blobs.blobId, blobId),
					expectedState === undefined
						? undefined
						: eq(doSchema.blobs.state, expectedState),
				),
			)
			.returning()
			.all()
			.map(toBlobRow);
	}
	deleteCollectibleBlobs(blobIds: readonly string[], now: number): BlobRow[] {
		if (blobIds.length === 0) return [];
		return this.handle.db
			.delete(doSchema.blobs)
			.where(
				and(
					blobIdIn(blobIds),
					collectibleBlob(now),
				),
			)
			.returning()
			.all()
			.map(toBlobRow);
	}
	listStaleStagedBlobs(uploadedBefore: number, limit: number): BlobRow[] {
		return this.handle.db
			.select()
			.from(doSchema.blobs)
			.where(
				and(
					eq(doSchema.blobs.state, "staged"),
					lte(doSchema.blobs.lastUploadedAt, uploadedBefore),
				),
			)
			.orderBy(asc(doSchema.blobs.lastUploadedAt), asc(doSchema.blobs.blobId))
			.limit(limit)
			.all()
			.map(toBlobRow);
	}
}
export function toBlobRow(row: typeof doSchema.blobs.$inferSelect): BlobRow {
	return {
		blobId: row.blobId,
		state: row.state as BlobState,
		sizeBytes: Number(row.sizeBytes),
		createdAt: Number(row.createdAt),
		lastUploadedAt: Number(row.lastUploadedAt),
		deleteAfter: row.deleteAfter === null ? null : Number(row.deleteAfter),
	};
}
