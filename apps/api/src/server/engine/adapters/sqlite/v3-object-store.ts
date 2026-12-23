import { Buffer } from "node:buffer";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { blobs, objectMembers, transfers } from "../../../db/do";
import type {
  ObjectEdge,
  PendingWrite,
  StoredMember,
  V3ObjectStore,
} from "../../application/ports/v3-object-store";
import {
  MAX_BATCH_CHILDREN,
  type Allocation,
  type StoredObject,
} from "../../domain/blobs/v3-objects";
import { pageState } from "./blob-collectability";
import { idBatches } from "./id-batches";
import { runChanges, type CoordinatorStorageHandle } from "./storage-handle";

// Durable SQLite permits 100 bindings per statement. Child rows bind ten
// fields (no checksum yet), and membership rows bind four.
const CHILDREN_PER_INSERT = 10;
const EDGES_PER_INSERT = 25;

function storedObject(row: typeof blobs.$inferSelect): StoredObject | null {
  if (row.kind === "whole") return null;
  if (!row.storageGeneration || !row.ownerEntryId) throw new Error("Invalid v3 object identity");
  return {
    ...row,
    kind: row.kind,
    storageGeneration: row.storageGeneration,
    ownerEntryId: row.ownerEntryId,
    state: row.state as StoredObject["state"],
  };
}

function staged(object: Allocation, rootGeneration: string, now: number) {
  return {
    ...object,
    state: "staged",
    createdAt: now,
    lastUploadedAt: now,
    stagedRootGeneration: rootGeneration,
  };
}

function writeIdentity(blobId: string, generation: string, ioUntil: number) {
  return and(
    eq(blobs.blobId, blobId),
    eq(blobs.storageGeneration, generation),
    eq(blobs.state, "staged"),
    eq(blobs.ioUntil, ioUntil),
  );
}

export class SqliteV3ObjectStore implements V3ObjectStore {
  constructor(private readonly handle: CoordinatorStorageHandle) {}

  read(blobId: string): StoredObject | null {
    const row = this.handle.db.select().from(blobs).where(eq(blobs.blobId, blobId)).get();
    return row ? storedObject(row) : null;
  }

  readMany(blobIds: readonly string[]) {
    const result = new Map<string, StoredObject>();
    for (const batch of idBatches(blobIds)) {
      const rows = this.handle.db.select().from(blobs).where(inArray(blobs.blobId, batch)).all();
      for (const row of rows) {
        const object = storedObject(row);
        if (object) result.set(object.blobId, object);
      }
    }
    return result;
  }

  insert(object: Allocation, rootGeneration: string, now: number, checksum?: Uint8Array) {
    const insert = this.handle.db
      .insert(blobs)
      .values({
        ...staged(object, rootGeneration, now),
        cipherSha256: checksum && Buffer.from(checksum),
      })
      .onConflictDoNothing({ target: blobs.blobId });
    return runChanges(this.handle, insert) === 1;
  }

  insertChildren(objects: readonly Allocation[], rootGeneration: string, now: number) {
    for (let i = 0; i < objects.length; i += CHILDREN_PER_INSERT) {
      const rows = objects
        .slice(i, i + CHILDREN_PER_INSERT)
        .map((object) => staged(object, rootGeneration, now));
      const insert = this.handle.db
        .insert(blobs)
        .values(rows)
        .onConflictDoNothing({ target: blobs.blobId });
      if (runChanges(this.handle, insert) !== rows.length) return false;
    }
    return true;
  }

  revive(blobIds: readonly string[]) {
    for (const batch of idBatches(blobIds)) {
      this.handle.db
        .update(blobs)
        .set({ state: "live", deleteAfter: null })
        .where(and(inArray(blobs.blobId, batch), eq(pageState, "pending_delete")))
        .run();
    }
  }

  addEdges(edges: readonly ObjectEdge[]) {
    for (let i = 0; i < edges.length; i += EDGES_PER_INSERT) {
      this.handle.db
        .insert(objectMembers)
        .values(edges.slice(i, i + EDGES_PER_INSERT))
        .run();
    }
  }

  hasMember(parentId: string, childId: string) {
    return !!this.handle.db
      .select({ id: objectMembers.childId })
      .from(objectMembers)
      .where(and(eq(objectMembers.parentId, parentId), eq(objectMembers.childId, childId)))
      .get();
  }

  lastMember(parentId: string) {
    return (
      this.handle.db
        .select({ batch: objectMembers.declarationBatch, childId: objectMembers.childId })
        .from(objectMembers)
        .where(eq(objectMembers.parentId, parentId))
        .orderBy(desc(objectMembers.declarationBatch), desc(objectMembers.childId))
        .limit(1)
        .get() ?? null
    );
  }

  batch(parentId: string, batch: number): StoredMember[] {
    return this.handle.db
      .select({
        blobId: objectMembers.childId,
        createdHere: objectMembers.createdHere,
        kind: blobs.kind,
        sizeBytes: blobs.sizeBytes,
        pageMembers: blobs.pageMembers,
        ownerEntryId: blobs.ownerEntryId,
        ioUntil: blobs.ioUntil,
        state: blobs.state,
      })
      .from(objectMembers)
      .innerJoin(blobs, eq(blobs.blobId, objectMembers.childId))
      .where(and(eq(objectMembers.parentId, parentId), eq(objectMembers.declarationBatch, batch)))
      .orderBy(asc(objectMembers.childId))
      .limit(MAX_BATCH_CHILDREN)
      .all();
  }

  ownsPage(rootId: string, pageId: string) {
    return !!this.handle.db
      .select({ id: objectMembers.childId })
      .from(objectMembers)
      .where(
        and(
          eq(objectMembers.parentId, rootId),
          eq(objectMembers.childId, pageId),
          eq(objectMembers.createdHere, true),
        ),
      )
      .get();
  }

  declaredPageMembers(rootId: string) {
    // At most four root batches. No page can start declaring blocks
    // while the root is still being declared. Reused pages cost one edge.
    return this.handle.db
      .select({ total: sql<number>`coalesce(sum(${blobs.pageMembers}), 0)` })
      .from(objectMembers)
      .innerJoin(blobs, eq(objectMembers.childId, blobs.blobId))
      .where(and(eq(objectMembers.parentId, rootId), eq(objectMembers.createdHere, true)))
      .get()!.total;
  }

  countChildren(parentId: string) {
    return this.handle.db
      .select({ n: count() })
      .from(objectMembers)
      .where(eq(objectMembers.parentId, parentId))
      .get()!.n;
  }

  pageComplete(pageId: string, entryId: string, expectedMembers: number) {
    // Count every edge, including any that fail the block checks.
    const { edges, ready } = this.handle.db
      .select({ edges: count(), ready: count(blobs.blobId) })
      .from(objectMembers)
      .leftJoin(
        blobs,
        and(
          eq(blobs.blobId, objectMembers.childId),
          eq(blobs.kind, "block"),
          eq(blobs.ownerEntryId, entryId),
          eq(blobs.state, "live"),
        ),
      )
      .where(eq(objectMembers.parentId, pageId))
      .get()!;
    return edges === expectedMembers && ready === expectedMembers;
  }

  confirm(blobId: string, checksum: Uint8Array, now: number) {
    this.handle.db
      .update(blobs)
      .set({
        state: "live",
        stagedRootGeneration: null,
        deleteAfter: null,
        ioUntil: null,
        cipherSha256: Buffer.from(checksum),
        lastUploadedAt: now,
      })
      .where(and(eq(blobs.blobId, blobId), eq(blobs.state, "staged")))
      .run();
  }

  pinWrite(write: PendingWrite) {
    const update = this.handle.db
      .update(blobs)
      .set({
        cipherSha256: Buffer.from(write.checksum),
        ioUntil: write.ioUntil,
        lastUploadedAt: write.startedAt,
      })
      .where(
        and(
          eq(blobs.blobId, write.blobId),
          eq(blobs.storageGeneration, write.generation),
          eq(blobs.state, "staged"),
          isNull(blobs.ioUntil),
        ),
      );
    return runChanges(this.handle, update) === 1;
  }

  dueWrites(now: number, limit: number): PendingWrite[] {
    return this.handle.db
      .select()
      .from(blobs)
      .where(and(lte(blobs.ioUntil, now), ne(blobs.kind, "whole")))
      .orderBy(blobs.ioUntil, blobs.blobId)
      .limit(limit)
      .all()
      .map((row) => {
        const { kind, storageGeneration, stagedRootGeneration, cipherSha256, ioUntil } = row;
        if (
          kind === "whole" ||
          !storageGeneration ||
          !stagedRootGeneration ||
          !cipherSha256 ||
          ioUntil === null
        ) {
          throw new Error("Invalid pending ciphertext write");
        }
        return {
          blobId: row.blobId,
          kind,
          sizeBytes: row.sizeBytes,
          startedAt: row.lastUploadedAt,
          generation: storageGeneration,
          rootGeneration: stagedRootGeneration,
          checksum: cipherSha256,
          ioUntil,
        };
      });
  }

  nextWriteAt() {
    return (
      this.handle.db
        .select({ at: blobs.ioUntil })
        .from(blobs)
        .where(and(isNotNull(blobs.ioUntil), ne(blobs.kind, "whole")))
        .orderBy(blobs.ioUntil, blobs.blobId)
        .limit(1)
        .get()?.at ?? null
    );
  }

  deferWrite(write: PendingWrite, until: number) {
    const update = this.handle.db
      .update(blobs)
      .set({ ioUntil: until })
      .where(writeIdentity(write.blobId, write.generation, write.ioUntil));
    return runChanges(this.handle, update) === 1;
  }

  discardRejectedBlock(transferId: string, write: PendingWrite) {
    const { db } = this.handle;
    const upload = db
      .delete(transfers)
      .where(
        and(
          eq(transfers.transferId, transferId),
          eq(transfers.direction, "upload"),
          eq(transfers.phase, "open"),
          isNull(transfers.memberKind),
          eq(transfers.rootId, write.blobId),
        ),
      );
    if (runChanges(this.handle, upload) !== 1)
      throw new Error("Rejected block reservation changed");
    const block = db
      .delete(blobs)
      .where(
        and(
          writeIdentity(write.blobId, write.generation, write.ioUntil),
          eq(blobs.kind, "block"),
          eq(blobs.stagedRootGeneration, write.generation),
        ),
      );
    if (runChanges(this.handle, block) !== 1) throw new Error("Rejected block reservation changed");
  }

  clearWrite(blobId: string, generation: string, observedUntil: number, resetChecksum = false) {
    const update = this.handle.db
      .update(blobs)
      .set({ ioUntil: null, cipherSha256: resetChecksum ? null : undefined })
      .where(writeIdentity(blobId, generation, observedUntil));
    return runChanges(this.handle, update) === 1;
  }
}
