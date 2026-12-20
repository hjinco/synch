import { Buffer } from "node:buffer";
import { and, desc, eq, getTableColumns, gt, inArray, sql } from "drizzle-orm";
import { blobs, objectMembers, transfers } from "../../../db/do";
import { encodeId } from "../../../db/do/uuid";
import type {
  InitialUpload,
  NewUpload,
  UploadProgress,
  UploadStore,
} from "../../application/ports/upload-store";
import { runChanges, type CoordinatorStorageHandle } from "./storage-handle";

export class SqliteUploadStore implements UploadStore {
  constructor(private readonly handle: CoordinatorStorageHandle) {}

  commit(transferId: string, now: number) {
    const update = this.handle.db
      .update(transfers)
      .set({ phase: "committed", expiresAt: now })
      .where(
        and(
          eq(transfers.transferId, transferId),
          eq(transfers.direction, "upload"),
          eq(transfers.phase, "sealed"),
          gt(transfers.expiresAt, now),
        ),
      );
    if (runChanges(this.handle, update) !== 1)
      throw new Error("Could not complete sealed transfer");
  }

  // Settlement has already checked the generation of the object being written.
  // Only descendants need a join to resolve the root of their upload.
  writerForObject(blobId: string, generation: string, rootGeneration: string) {
    const active = sql`${transfers.direction} = 'upload' AND ${transfers.phase} IN ('open', 'sealed')`;
    const { db } = this.handle;
    const row =
      generation === rootGeneration
        ? db
            .select()
            .from(transfers)
            .where(and(active, eq(transfers.rootId, blobId)))
            .get()
        : db
            .select(getTableColumns(transfers))
            .from(blobs)
            .innerJoin(transfers, eq(transfers.rootId, blobs.blobId))
            .where(and(active, eq(blobs.storageGeneration, rootGeneration)))
            .get();
    return this.upload(row);
  }

  read(transferId: string) {
    return this.upload(
      this.handle.db.select().from(transfers).where(eq(transfers.transferId, transferId)).get(),
    );
  }

  private upload(row: typeof transfers.$inferSelect | undefined) {
    if (!row || row.direction !== "upload") return null;
    const { mutationId, baseRevision, requestHash, expectedMembers } = row;
    if (!mutationId || baseRevision === null || !requestHash || expectedMembers === null) {
      throw new Error("Invalid upload identity");
    }
    return { ...row, mutationId, baseRevision, requestHash, expectedMembers };
  }

  private activeWriter(condition: ReturnType<typeof and>) {
    // Match the predicates of the partial unique indexes.
    return (
      this.handle.db
        .select({
          transferId: transfers.transferId,
          expiresAt: transfers.expiresAt,
        })
        .from(transfers)
        .where(
          and(
            sql`${transfers.direction} = 'upload' AND ${transfers.phase} IN ('open', 'sealed')`,
            condition,
          ),
        )
        .get() ?? null
    );
  }

  writerForMutation(localVaultId: string, mutationId: string) {
    return this.activeWriter(
      and(eq(transfers.localVaultId, localVaultId), eq(transfers.mutationId, mutationId)),
    );
  }

  writers({ rootId, localVaultId, mutationId }: NewUpload) {
    const root = this.activeWriter(eq(transfers.rootId, rootId));
    const mutation = this.writerForMutation(localVaultId, mutationId);
    const matches = root ? [root] : [];
    if (mutation && mutation.transferId !== root?.transferId) matches.push(mutation);
    return matches;
  }

  insert(input: InitialUpload) {
    const insert = this.handle.db
      .insert(transfers)
      .values({
        ...input,
        requestHash: Buffer.from(input.requestHash),
        direction: "upload",
      })
      .onConflictDoNothing();
    return runChanges(this.handle, insert) === 1;
  }

  progress(
    transferId: string,
    { declared = 0, missing = 0, sealBlock = false, expiresAt }: UploadProgress,
  ) {
    if (declared === 0 && missing === 0 && !sealBlock && expiresAt === undefined) return;
    this.handle.db
      .update(transfers)
      .set({
        declaredMembers: sql`${transfers.declaredMembers} + ${declared}`,
        missingCount: sql`${transfers.missingCount} + ${missing}`,
        phase: sealBlock ? "sealed" : undefined,
        expiresAt,
      })
      .where(and(eq(transfers.transferId, transferId), eq(transfers.phase, "open")))
      .run();
  }

  renew(transferId: string, expiresAt: number) {
    this.handle.db
      .update(transfers)
      .set({ expiresAt })
      .where(
        and(eq(transfers.transferId, transferId), inArray(transfers.phase, ["open", "sealed"])),
      )
      .run();
  }

  seal(transferId: string, expiresAt: number) {
    this.handle.db
      .update(transfers)
      .set({ phase: "sealed", expiresAt })
      .where(and(eq(transfers.transferId, transferId), eq(transfers.phase, "open")))
      .run();
  }

  previousPage(rootId: string, pageId: string) {
    // New pages are declared in ascending order. Skip immutable reused pages.
    const row = this.handle.db
      .select({ id: objectMembers.childId, members: blobs.pageMembers })
      .from(objectMembers)
      .innerJoin(blobs, eq(blobs.blobId, objectMembers.childId))
      .where(
        and(
          eq(objectMembers.parentId, rootId),
          eq(objectMembers.createdHere, true),
          sql`(${objectMembers.declarationBatch}, ${objectMembers.childId}) < (
					SELECT declaration_batch, child_id FROM object_members
					WHERE parent_id = ${encodeId(rootId)} AND child_id = ${encodeId(pageId)}
				)`,
        ),
      )
      .orderBy(desc(objectMembers.declarationBatch), desc(objectMembers.childId))
      .limit(1)
      .get();
    if (!row) return null;
    if (row.members === null) throw new Error("Invalid upload page");
    return { id: row.id, members: row.members };
  }
}
