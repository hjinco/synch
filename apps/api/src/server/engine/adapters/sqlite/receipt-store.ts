import { Buffer } from "node:buffer";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { mutationReceipts as receipts } from "../../../db/do";
import type { MutationReceipt, ReceiptStore } from "../../application/ports/receipt-store";
import { lookupBatches } from "./id-batches";
import { runChanges, type CoordinatorStorageHandle } from "./storage-handle";

// Ten parameters per receipt and one expiry check per statement (100 maximum).
const RECEIPTS_PER_INSERT = 9;

export class SqliteReceiptStore implements ReceiptStore {
  constructor(private readonly handle: CoordinatorStorageHandle) {}

  private lookup(localVaultId: string, mutationId: string, now: number) {
    return this.handle.db
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.localVaultId, localVaultId),
          eq(receipts.mutationId, mutationId),
          gt(receipts.expiresAt, now),
        ),
      );
  }

  read(localVaultId: string, mutationId: string, now: number) {
    return this.lookup(localVaultId, mutationId, now).get() ?? null;
  }

  readMany(localVaultId: string, mutationIds: readonly string[], now: number) {
    const result = new Map<string, MutationReceipt>();
    for (const query of lookupBatches(mutationIds, (id) => this.lookup(localVaultId, id, now))) {
      for (const row of query.all()) result.set(row.mutationId, row);
    }
    return result;
  }

  saveMany(pending: readonly MutationReceipt[], now: number) {
    for (let i = 0; i < pending.length; i += RECEIPTS_PER_INSERT) {
      const rows = pending.slice(i, i + RECEIPTS_PER_INSERT).map((receipt) => ({
        ...receipt,
        requestHash: Buffer.from(receipt.requestHash),
        uploadRequestHash: receipt.uploadRequestHash && Buffer.from(receipt.uploadRequestHash),
      }));
      // Expired receipts can still exist until the next bounded GC pass.
      const insert = this.handle.db
        .insert(receipts)
        .values(rows)
        .onConflictDoUpdate({
          target: [receipts.localVaultId, receipts.mutationId],
          set: {
            userId: sql`excluded.user_id`,
            entryId: sql`excluded.entry_id`,
            requestHash: sql`excluded.request_hash`,
            uploadRequestHash: sql`excluded.upload_request_hash`,
            restoreSourceRevision: sql`excluded.restore_source_revision`,
            revision: sql`excluded.revision`,
            cursor: sql`excluded.cursor`,
            expiresAt: sql`excluded.expires_at`,
          },
          setWhere: lte(receipts.expiresAt, now),
        });
      if (runChanges(this.handle, insert) !== rows.length)
        throw new Error("Could not persist mutation receipt");
    }
  }
}
