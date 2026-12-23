import type { SQL } from "drizzle-orm";
import { and, eq, gte, inArray, sql } from "drizzle-orm";

import type { VaultHealthSnapshot } from "../../application/ports/health-store";
import * as doSchema from "../../../db/do";
import type { StorageStatusSnapshot } from "../../domain/vault-health/state";
import { collectiblePendingDelete } from "./blob-collectability";
import { initializeHealthCounts } from "./health-counts";
import type { CoordinatorStorageHandle } from "./storage-handle";

/** Live websocket count, kept separate from storage since it isn't backed by SQL. */
export interface CoordinatorSocketCounter {
  count(): number;
}

export class CoordinatorHealthStore {
  constructor(
    private readonly handle: CoordinatorStorageHandle,
    private readonly sockets: CoordinatorSocketCounter,
  ) {}

  readHealthSnapshot(now: number, activeCursorTtlMs: number): VaultHealthSnapshot | null {
    const activeSince = now - activeCursorTtlMs;
    const collectible = this.handle.db
      .select({
        count: sql<number>`count(*)`.as("collectible_count"),
        oldestDeleteAfter: sql<number | null>`min(${doSchema.blobs.deleteAfter})`.as(
          "oldest_delete_after",
        ),
      })
      .from(doSchema.blobs)
      .where(collectiblePendingDelete(now))
      .as("collectible_pending_delete");
    // Steady-state snapshots use one statement. On first use the seed runs
    // synchronously on the same exclusive connection before yielding.
    const state = this.handle.db
      .select({
        vaultId: doSchema.coordinatorState.vaultId,
        currentCursor: doSchema.coordinatorState.currentCursor,
        storageUsedBytes: doSchema.coordinatorState.storageUsedBytes,
        storageLimitBytes: doSchema.coordinatorState.storageLimitBytes,
        lastCommitAt: doSchema.coordinatorState.lastCommitAt,
        lastGcAt: doSchema.coordinatorState.lastGcAt,
        entryCount: doSchema.coordinatorState.entryCount,
        liveBlobCount: doSchema.coordinatorState.liveBlobCount,
        stagedBlobCount: scalarCount(doSchema.blobs, eq(doSchema.blobs.state, "staged")),
        pendingDeleteBlobCount: scalarCount(
          doSchema.blobs,
          inArray(doSchema.blobs.state, ["pending_delete", "deleting"]),
        ),
        collectiblePendingDeleteBlobCount: collectible.count,
        // V3 reservations expire with their transfer. Only legacy uploads use the stale-stage warning.
        oldestStagedBlobAt: sql<number | null>`(SELECT min(${doSchema.blobs.lastUploadedAt})
					FROM ${doSchema.blobs} WHERE ${and(
            sql`${doSchema.blobs.state} = 'staged'`,
            sql`${doSchema.blobs.kind} = 'whole'`,
          )})`,
        oldestPendingDeleteAt: collectible.oldestDeleteAfter,
        activeLocalVaultCount: scalarCount(
          doSchema.localVaultConnections,
          gte(doSchema.localVaultConnections.lastConnectedAt, activeSince),
        ),
      })
      .from(doSchema.coordinatorState)
      .leftJoin(collectible, sql`1 = 1`)
      .where(eq(doSchema.coordinatorState.id, 1))
      .get();
    if (!state) {
      return null;
    }

    const counts =
      state.entryCount === null || state.liveBlobCount === null
        ? initializeHealthCounts(this.handle)
        : state;
    const snapshot = {
      vaultId: state.vaultId,
      currentCursor: Number(state.currentCursor),
      entryCount: Number(counts.entryCount),
      liveBlobCount: Number(counts.liveBlobCount),
      stagedBlobCount: Number(state.stagedBlobCount),
      pendingDeleteBlobCount: Number(state.pendingDeleteBlobCount),
      collectiblePendingDeleteBlobCount: Number(state.collectiblePendingDeleteBlobCount ?? 0),
      storageUsedBytes: Number(state.storageUsedBytes),
      storageLimitBytes: Number(state.storageLimitBytes),
      activeLocalVaultCount: Number(state.activeLocalVaultCount),
      websocketCount: this.sockets.count(),
      oldestStagedBlobAgeMs: ageMs(now, state.oldestStagedBlobAt),
      oldestPendingDeleteAgeMs: ageMs(now, state.oldestPendingDeleteAt),
      lastCommitAt: nullableNumber(state.lastCommitAt),
      lastGcAt: nullableNumber(state.lastGcAt),
    } satisfies VaultHealthSnapshot;

    return snapshot;
  }

  readStorageStatus(): StorageStatusSnapshot {
    const state = this.handle.db
      .select({
        storageUsedBytes: doSchema.coordinatorState.storageUsedBytes,
        storageLimitBytes: doSchema.coordinatorState.storageLimitBytes,
      })
      .from(doSchema.coordinatorState)
      .where(eq(doSchema.coordinatorState.id, 1))
      .get();
    return {
      storageUsedBytes: Number(state?.storageUsedBytes ?? 0),
      storageLimitBytes: Number(state?.storageLimitBytes ?? 0),
    };
  }
}

function scalarCount(
  table: Parameters<ReturnType<CoordinatorStorageHandle["db"]["select"]>["from"]>[0],
  condition: SQL,
): SQL<number> {
  return sql<number>`(SELECT count(*) FROM ${table} WHERE ${condition})`;
}

function nullableNumber(value: number | null): number | null {
  return value === null ? null : Number(value);
}

function ageMs(now: number, timestamp: number | null): number | null {
  if (timestamp === null) {
    return null;
  }
  return Math.max(0, now - Number(timestamp));
}
