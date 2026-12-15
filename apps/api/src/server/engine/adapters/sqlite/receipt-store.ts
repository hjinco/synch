import { Buffer } from "node:buffer";
import { and, eq, gt, lte } from "drizzle-orm";
import { mutationReceipts as receipts } from "../../../db/do";
import type { MutationReceipt, ReceiptStore } from "../../application/ports/receipt-store";
import type { CoordinatorStorageHandle } from "./storage-handle";

export class SqliteReceiptStore implements ReceiptStore {
	constructor(private readonly handle: CoordinatorStorageHandle) {}

	read(localVaultId: string, mutationId: string, now: number) {
		return this.handle.db.select().from(receipts).where(and(
			eq(receipts.localVaultId, localVaultId), eq(receipts.mutationId, mutationId),
			gt(receipts.expiresAt, now),
		)).get() ?? null;
	}

	save(receipt: MutationReceipt, now: number) {
		const { localVaultId, mutationId, requestHash, uploadRequestHash, ...result } = receipt;
		const fields = {
			...result,
			requestHash: Buffer.from(requestHash),
			uploadRequestHash: uploadRequestHash && Buffer.from(uploadRequestHash),
		};
		// Expired receipts can still exist until the next bounded GC pass.
		const saved = this.handle.db.insert(receipts).values({ localVaultId, mutationId, ...fields })
			.onConflictDoUpdate({
				target: [receipts.localVaultId, receipts.mutationId],
				set: fields, setWhere: lte(receipts.expiresAt, now),
			}).returning({ id: receipts.mutationId }).get();
		if (!saved) throw new Error("Could not persist mutation receipt");
	}
}
