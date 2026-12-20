import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { entries, entryVersions, transfers } from "../../../db/do";
import type { LeaseStore, ReadLease } from "../../application/ports/lease-store";
import type { RevisionRef } from "../../domain/transfers/download";
import { runChanges, type CoordinatorStorageHandle } from "./storage-handle";

export class SqliteLeaseStore implements LeaseStore {
  constructor(private readonly handle: CoordinatorStorageHandle) {}

  referencesRevision({ rootId, entryId, revision }: RevisionRef, now: number) {
    const { db } = this.handle;
    const one = { found: sql<number>`1` };
    if (
      db
        .select(one)
        .from(entries)
        .where(
          and(
            eq(entries.entryId, entryId),
            eq(entries.revision, revision),
            eq(entries.blobId, rootId),
            eq(entries.deleted, 0),
          ),
        )
        .get()
    )
      return true;
    // Use the full revision index. Several snapshots may refer to the
    // same revision, or share ciphertext with other revisions.
    return !!db
      .select(one)
      .from(entryVersions)
      .where(
        and(
          eq(entryVersions.entryId, entryId),
          eq(entryVersions.sourceRevision, revision),
          eq(entryVersions.blobId, rootId),
          gt(entryVersions.expiresAt, now),
          eq(entryVersions.opType, "upsert"),
        ),
      )
      .limit(1)
      .get();
  }

  findRead(readId: string): ReadLease | null {
    const row = this.handle.db
      .select({
        readId: transfers.transferId,
        rootId: transfers.rootId,
        entryId: transfers.entryId,
        userId: transfers.userId,
        localVaultId: transfers.localVaultId,
        revision: transfers.baseRevision,
        expiresAt: transfers.expiresAt,
      })
      .from(transfers)
      .where(
        and(
          eq(transfers.transferId, readId),
          eq(transfers.direction, "read"),
          eq(transfers.phase, "open"),
        ),
      )
      .get();
    if (!row || row.revision === null) return null;
    return { ...row, revision: row.revision };
  }

  insertRead({ readId, revision, ...lease }: ReadLease) {
    const insert = this.handle.db
      .insert(transfers)
      .values({
        ...lease,
        transferId: readId,
        baseRevision: revision,
        direction: "read",
        phase: "open",
      })
      .onConflictDoNothing();
    return runChanges(this.handle, insert) === 1;
  }

  renewRead(readId: string, expiresAt: number, now: number) {
    const update = this.handle.db
      .update(transfers)
      .set({ expiresAt })
      .where(
        and(
          eq(transfers.transferId, readId),
          eq(transfers.direction, "read"),
          eq(transfers.phase, "open"),
          gt(transfers.expiresAt, now),
        ),
      );
    return runChanges(this.handle, update) === 1;
  }

  closePin(transferId: string, now: number, direction: "upload" | "read") {
    const identity = and(eq(transfers.transferId, transferId), eq(transfers.direction, direction));
    if (direction === "read") {
      // Reads have no replay journal. Never accumulate one closed row
      // per GET while a busy vault defers idle collection.
      return (
        this.handle.db
          .delete(transfers)
          .where(and(identity, eq(transfers.phase, "open")))
          .returning({ rootId: transfers.rootId })
          .get()?.rootId ?? null
      );
    }
    const row = this.handle.db
      .update(transfers)
      .set({ phase: "closed", expiresAt: now })
      .where(and(identity, inArray(transfers.phase, ["open", "sealed"])))
      .returning({ rootId: transfers.rootId })
      .get();
    return row?.rootId ?? null;
  }
}
