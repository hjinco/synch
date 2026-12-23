import { and, asc, eq, inArray, isNotNull, lte, not, sql } from "drizzle-orm";
import * as doSchema from "../../../db/do";
import type { BlobReferenceStore, BlobStore } from "../../application/ports/blob-store";
import type { BlobReferenceFacts, BlobRow, BlobState } from "../../domain/blobs/model";
import { V3_DELETE_GRACE_MS } from "../../domain/blobs/gc-policy";
import { retireUnpinnedObjects } from "./retire-objects";
import { pageState } from "./blob-collectability";
import {
  currentBlobReference,
  lastHistoryExpiry,
  noObjectPins,
  retainedBlobReference,
} from "./blob-reference-facts";
import { runChanges, type CoordinatorStorageHandle } from "./storage-handle";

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
        setWhere: eq(doSchema.blobs.kind, "whole"),
        set: {
          state: "staged",
          lastUploadedAt: input.now,
          deleteAfter: input.deleteAfter,
        },
      })
      .run();
  }
  updateState(blobId: string, state: BlobState, deleteAfter: number | null): void {
    const update = this.handle.db
      .update(doSchema.blobs)
      .set({ state, deleteAfter })
      .where(and(eq(doSchema.blobs.blobId, blobId), eq(doSchema.blobs.kind, "whole")));
    if (runChanges(this.handle, update) !== 1)
      throw new Error("Could not persist whole blob state");
  }
  listStaleStagedBlobs(uploadedBefore: number, limit: number): BlobRow[] {
    return this.handle.db
      .select()
      .from(doSchema.blobs)
      .where(
        and(
          sql`${doSchema.blobs.state} = 'staged'`,
          sql`${doSchema.blobs.kind} = 'whole'`,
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
    kind: row.kind,
    ownerEntryId: row.ownerEntryId,
    storageGeneration: row.storageGeneration,
    ioUntil: row.ioUntil,
    state: row.state as BlobState,
    sizeBytes: Number(row.sizeBytes),
    createdAt: Number(row.createdAt),
    lastUploadedAt: Number(row.lastUploadedAt),
    deleteAfter: row.deleteAfter === null ? null : Number(row.deleteAfter),
  };
}

export class CoordinatorBlobReferenceStore implements BlobReferenceStore {
  constructor(private readonly handle: CoordinatorStorageHandle) {}

  read(blobId: string, now: number): BlobReferenceFacts {
    const [row] = this.handle.db.all<{ currentRef: number; historyRef: number }>(sql`
			SELECT ${currentBlobReference(blobId)} AS currentRef,
			       ${retainedBlobReference(now, blobId)} AS historyRef
		`);
    return {
      hasCurrentReference: Boolean(row.currentRef),
      hasRetainedHistory: Boolean(row.historyRef),
    };
  }

  retireUnpinned(ids: readonly string[], now: number) {
    return retireUnpinnedObjects(this.handle, ids, now);
  }

  retireForHistoryPurge(entryId: string, now: number) {
    // A previous GC pass may have deferred a shared blob to the expiry of
    // this entry. Recompute its deadline while the affected IDs are indexed.
    const { db } = this.handle;
    const { blobs, entryVersions } = doSchema;
    const affected = db
      .select({ id: entryVersions.blobId })
      .from(entryVersions)
      .where(and(eq(entryVersions.entryId, entryId), isNotNull(entryVersions.blobId)));
    db.update(blobs)
      .set({
        state: "pending_delete",
        deleteAfter: sql`CASE WHEN ${blobs.kind} = 'whole'
				THEN coalesce(${lastHistoryExpiry(now, entryId)}, ${now})
				ELSE ${now + V3_DELETE_GRACE_MS} END`,
      })
      .where(
        and(
          inArray(blobs.blobId, affected),
          sql`((${blobs.kind} = 'whole' AND ${pageState} IN ('live', 'pending_delete'))
				OR (${blobs.kind} <> 'whole' AND ${pageState} = 'live'
					AND ${lastHistoryExpiry(now, entryId)} IS NULL AND ${noObjectPins(now)}))`,
          not(currentBlobReference()),
        ),
      )
      .run();
  }
}
