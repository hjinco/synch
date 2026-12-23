import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";
import { STAGED_BLOB_STALE_MS, type PhysicalObject } from "../../domain/blobs/model";
import { DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS } from "../../domain/vault-health/health-policy";
import type { BlobObjectKeyBuilder, BlobObjectRepository } from "../ports/blob-objects";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { DeletionClaim, ExpiredTransfer } from "../ports/blob-gc-queries";
import { claimForDeletion, DeletionKeyError, settleDeletion } from "./accounting";
import type { BlobOperationLocks } from "./operation-locks";

type Dependencies = {
  blobLocks: BlobOperationLocks;
  unitOfWork: CoordinatorUnitOfWork<"blobs" | "gc" | "maintenance" | "state" | "versions">;
  blobStorage: Pick<BlobObjectRepository, "delete" | "deleteMany">;
  objectKeyBuilder: Pick<BlobObjectKeyBuilder, "blobObjectKey">;
  onTransfersExpired?: (expired: ExpiredTransfer[]) => void;
};

type RepairDeletion =
  | { kind: "skipped" | "protected" | "deleted" }
  | { kind: "failed"; error: unknown };

export type BlobDeletion = ReturnType<typeof createBlobDeletion>;

/** Only durable claims may reach storage. Keep I/O between the preparation
 * and settlement transactions so failures leave a retryable, charged row. */
export function createBlobDeletion({
  blobLocks,
  unitOfWork,
  blobStorage,
  objectKeyBuilder,
  onTransfersExpired,
}: Dependencies) {
  function keyFor(vaultId: string) {
    return (blobId: string, physical?: PhysicalObject) =>
      objectKeyBuilder.blobObjectKey(vaultId, blobId, physical);
  }

  function prepareBatch(vaultId: string, now: number, retryBefore: number) {
    const { expired, claims } = unitOfWork.run((stores) => {
      stores.versions.expireEntryVersions(now, GC_BATCH_SIZE);
      const expired = stores.gc.expireTransfers(now, GC_BATCH_SIZE);
      const ids = stores.gc.dueBlobIds(now, GC_BATCH_SIZE, retryBefore);
      const claims = claimForDeletion(
        stores,
        blobLocks.available(ids),
        keyFor(vaultId),
        now,
        retryBefore,
      );
      return { expired, claims };
    });
    // Only a committed deletion makes the same ID available again.
    if (expired.length) onTransfersExpired?.(expired);
    return claims;
  }

  function settleConfirmed(claims: readonly DeletionClaim[], now: number, flushAt: number) {
    return unitOfWork.run((stores) => {
      const count = settleDeletion(stores, claims).length;
      // An interrupted last pass leaves no due objects for a retry.
      // Persist the summary with accounting, even before GC completes.
      if (count) stores.maintenance.enqueueEarlier("health_summary_flush", flushAt, now);
      return count;
    });
  }

  async function collectBatch(vaultId: string, now: number, retryBefore: number) {
    const claims = prepareBatch(vaultId, now, retryBefore);
    if (!claims.length) return { deleted: 0, failedKeys: [] };

    // The claim excludes new references without holding locks during storage I/O.
    const { failedKeys } = await blobStorage.deleteMany(claims.map((claim) => claim.storageKey));
    const failed = new Set(failedKeys);
    const confirmed = claims.filter((claim) => !failed.has(claim.storageKey));
    const deleted = settleConfirmed(confirmed, now, now + DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS);
    return { deleted, failedKeys };
  }

  function prepareStaleStage(vaultId: string, blobId: string, now: number) {
    return unitOfWork.run((stores) => {
      // A commit or retry may have finished while repair waited for the lock.
      const current = stores.blobs.readBlob(blobId);
      if (
        current?.kind !== "whole" ||
        current.state !== "staged" ||
        current.lastUploadedAt > now - STAGED_BLOB_STALE_MS
      ) {
        return { kind: "skipped" } as const;
      }
      const [claim] = claimForDeletion(stores, [blobId], keyFor(vaultId), now);
      return claim ? ({ kind: "claimed", claim } as const) : ({ kind: "protected" } as const);
    });
  }

  function deleteStaleStage(vaultId: string, blobId: string, now: number): Promise<RepairDeletion> {
    return blobLocks.run([blobId], async () => {
      let prepared;
      try {
        prepared = prepareStaleStage(vaultId, blobId, now);
      } catch (error) {
        if (!(error instanceof DeletionKeyError)) throw error;
        return { kind: "failed", error };
      }
      if (prepared.kind !== "claimed") return prepared;
      const { claim } = prepared;
      try {
        await blobStorage.delete(claim.storageKey);
        settleConfirmed([claim], now, now);
        return { kind: "deleted" };
      } catch (error) {
        return { kind: "failed", error };
      }
    });
  }

  return { collectBatch, deleteStaleStage };
}
