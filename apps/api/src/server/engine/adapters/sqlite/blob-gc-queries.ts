import { and, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { blobs, objectMembers } from "../../../db/do";
import type {
  BlobGcCandidate,
  BlobGcQueries,
  DeletionClaim,
} from "../../application/ports/blob-gc-queries";
import { decodeId, encodeId, type StoredId } from "../../../db/do/uuid";
import { GC_QUIET_MS, receiptGcDeadline } from "../../domain/blobs/gc-policy";
import { compareIds, idBatches } from "./id-batches";
import { pageState } from "./blob-collectability";
import {
  activeTransfer,
  blobReferenceColumns,
  currentBlobReference,
  incomingEdge,
  lastHistoryExpiry,
  outgoingEdge,
} from "./blob-reference-facts";
import { retireUnpinnedObjects } from "./retire-objects";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class CoordinatorBlobGcQueries implements BlobGcQueries {
  constructor(private readonly handle: CoordinatorStorageHandle) {}

  readCandidates(ids: readonly string[], now: number): BlobGcCandidate[] {
    return idBatches(ids)
      .flatMap((batch) =>
        this.handle.db
          .select({
            blobId: blobs.blobId,
            kind: blobs.kind,
            storageGeneration: blobs.storageGeneration,
            state: blobs.state,
            deleteAfter: blobs.deleteAfter,
            ioUntil: blobs.ioUntil,
            hasIncomingEdge: sql<number>`${incomingEdge()}`,
            hasActiveTransfer: sql<number>`${activeTransfer(now)}`,
            ...blobReferenceColumns(now),
          })
          .from(blobs)
          .where(inArray(blobs.blobId, batch))
          .all(),
      )
      .sort(
        (a, b) =>
          (a.deleteAfter ?? -Infinity) - (b.deleteAfter ?? -Infinity) ||
          compareIds(a.blobId, b.blobId),
      )
      .map((row) => ({
        ...row,
        state: row.state as BlobGcCandidate["state"],
        hasCurrentReference: Boolean(row.hasCurrentReference),
        hasRetainedHistory: Boolean(row.hasRetainedHistory),
        hasIncomingEdge: Boolean(row.hasIncomingEdge),
        hasActiveTransfer: Boolean(row.hasActiveTransfer),
      }));
  }

  // One index head per state / phase, including on a cold coordinator.
  nextDeadline(now: number): number | null {
    // Use scalar subqueries to stay below the Durable SQLite compound SELECT limit.
    const deadlines = this.handle
      .exec<Record<string, number | null>>(`
			SELECT (SELECT min(delete_after) FROM blobs WHERE state = 'staged') AS staged,
			       (SELECT min(delete_after) FROM blobs WHERE state = 'pending_delete') AS pending,
			       (SELECT min(delete_after) FROM blobs WHERE state = 'deleting') AS deleting,
			       (SELECT min(expires_at) FROM entry_versions) AS history,
			       (SELECT min(expires_at) FROM mutation_receipts) AS receipts,
			       (SELECT min(expires_at) FROM transfers WHERE phase = 'open') AS active,
			       (SELECT min(expires_at) FROM transfers WHERE phase = 'sealed') AS sealed,
			       (SELECT min(expires_at) FROM transfers WHERE phase = 'closed') AS closed,
			       (SELECT min(expires_at) FROM transfers WHERE phase = 'committed') AS committed
		`)
      .one();
    if (deadlines.receipts !== null)
      deadlines.receipts = receiptGcDeadline(deadlines.receipts, now);
    const due = Object.values(deadlines).filter((value) => value !== null);
    return due.length ? Math.max(now, Math.min(...due)) : null;
  }

  retryCount() {
    return (
      this.handle
        .exec<{ retry_count: number }>(
          "SELECT retry_count FROM maintenance_jobs WHERE key = 'blob_gc'",
        )
        .toArray()[0]?.retry_count ?? 0
    );
  }

  expireTransfers(now: number, limit: number) {
    // Constrain the first index column so each phase is a deadline range.
    const expired = this.handle.db.all<{
      transfer_id: StoredId;
      root_id: StoredId;
      user_id: string;
      local_vault_id: StoredId;
      direction: string;
    }>(sql`
			DELETE FROM transfers WHERE transfer_id IN (
				SELECT transfer_id FROM transfers
				WHERE phase IN ('open', 'sealed', 'closed', 'committed') AND expires_at <= ${now}
				ORDER BY phase, expires_at, transfer_id LIMIT ${limit}
			) RETURNING transfer_id, root_id, user_id, local_vault_id, direction`);
    const roots = expired.map((row) => decodeId(row.root_id));
    retireUnpinnedObjects(this.handle, roots, now);
    // Receipts own no references, even if the original upload is still present.
    this.handle.exec(
      `DELETE FROM mutation_receipts WHERE (local_vault_id, mutation_id) IN (
			SELECT local_vault_id, mutation_id FROM mutation_receipts
			WHERE expires_at <= ? ORDER BY expires_at LIMIT ?
		)`,
      now,
      limit,
    );
    return expired.map((row, i) => ({
      transferId: decodeId(row.transfer_id),
      userId: row.user_id,
      localVaultId: decodeId(row.local_vault_id),
      readRootId: row.direction === "read" ? roots[i] : undefined,
    }));
  }

  dueBlobIds(now: number, limit: number, retryBefore: number) {
    // Merge three ordered (state, delete_after) index ranges. A failed
    // claim moves behind older work when its retry deadline advances.
    return this.handle.db
      .all<{ blob_id: StoredId }>(sql`
			SELECT blob_id, delete_after FROM blobs WHERE state = 'deleting' AND delete_after <= ${retryBefore}
			 UNION ALL
			 SELECT blob_id, delete_after FROM blobs WHERE state = 'pending_delete' AND delete_after <= ${now}
			 UNION ALL
			 SELECT blob_id, delete_after FROM blobs WHERE state = 'staged' AND delete_after <= ${now}
			 ORDER BY delete_after LIMIT ${limit}
		`)
      .map((row) => decodeId(row.blob_id));
  }

  deferProtected(ids: readonly string[], now: number) {
    // A due legacy key pinned only by readers waits on the transfers'
    // own deadlines. Copying their expiry here would miss early closes.
    for (const batch of idBatches(ids)) {
      this.handle.db
        .update(blobs)
        .set({
          deleteAfter: sql`CASE
					WHEN ${blobs.ioUntil} IS NOT NULL THEN max(${now + GC_QUIET_MS}, ${blobs.ioUntil})
					WHEN ${blobs.kind} <> 'whole' THEN ${now + GC_QUIET_MS}
					WHEN ${currentBlobReference()} THEN NULL
					WHEN ${blobs.state} = 'staged' AND ${activeTransfer(now)} THEN ${now + GC_QUIET_MS}
					ELSE ${lastHistoryExpiry(now)}
				END`,
        })
        .where(
          and(
            inArray(blobs.blobId, batch),
            inArray(pageState, ["staged", "pending_delete"]),
            lte(blobs.deleteAfter, now),
          ),
        )
        .run();
    }
  }

  claim(ids: readonly string[], retryAt: number) {
    for (const batch of idBatches(ids)) {
      this.handle.db
        .update(blobs)
        .set({ state: "deleting", deleteAfter: retryAt, stagedRootGeneration: null })
        .where(inArray(blobs.blobId, batch))
        .run();
    }
  }

  detach(parentIds: readonly string[], budget: number, now: number) {
    const remaining = new Set<string>();
    const children: string[] = [];
    for (const batch of idBatches(parentIds)) {
      // The primary key doubles as the durable continuation cursor.
      if (children.length < budget) {
        const detached = this.handle.db.all<{ child_id: StoredId }>(sql`
					DELETE FROM object_members WHERE (parent_id, declaration_batch, child_id) IN (
						SELECT parent_id, declaration_batch, child_id FROM object_members
						WHERE ${inArray(objectMembers.parentId, batch)}
						ORDER BY parent_id, declaration_batch, child_id LIMIT ${budget - children.length}
					) RETURNING child_id`);
        for (const row of detached) children.push(decodeId(row.child_id));
      }
      if (children.length < budget) continue;
      // Parents with work left must stay claimed, but retry immediately.
      const pending = this.handle.db
        .update(blobs)
        .set({ deleteAfter: now })
        .where(and(inArray(blobs.blobId, batch), eq(pageState, "deleting"), outgoingEdge()))
        .returning({ id: blobs.blobId })
        .all();
      for (const row of pending) remaining.add(row.id);
    }
    // A block can occur under many of these parents. Recheck it only
    // once, after removing all the edges from this pass.
    retireUnpinnedObjects(this.handle, children, now);
    return remaining;
  }

  settle(claims: readonly DeletionClaim[]) {
    const legacy = claims.filter((claim) => claim.generation === null).map((claim) => claim.blobId);
    const removed = idBatches(legacy).flatMap((batch) =>
      this.handle.db
        .delete(blobs)
        .where(
          and(
            inArray(blobs.blobId, batch),
            eq(pageState, "deleting"),
            isNull(blobs.storageGeneration),
          ),
        )
        .returning({ blobId: blobs.blobId, sizeBytes: blobs.sizeBytes })
        .all(),
    );
    const generated = claims.filter(
      (claim): claim is DeletionClaim & { generation: string } => claim.generation !== null,
    );
    // Match the exact pair, never two independent lists of IDs and generations.
    for (let i = 0; i < generated.length; i += 50) {
      const pairs = generated
        .slice(i, i + 50)
        .map((claim) => sql`(${encodeId(claim.blobId)}, ${encodeId(claim.generation)})`);
      removed.push(
        ...this.handle.db
          .delete(blobs)
          .where(sql`+${blobs.state} = 'deleting' AND (${blobs.blobId}, ${blobs.storageGeneration})
					IN (VALUES ${sql.join(pairs, sql`, `)})`)
          .returning({ blobId: blobs.blobId, sizeBytes: blobs.sizeBytes })
          .all(),
      );
    }
    return removed;
  }
}
