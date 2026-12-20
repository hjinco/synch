import {
  commitBlobIds,
  preflightCommitReferences,
  type BlobExists,
  type CheckReference,
} from "../blobs/references";
import type { BlobOperationLocks } from "../blobs/operation-locks";
import type { ReportError } from "../ports/runtime";
import type { EntrySession } from "../ports/session";
import type { CoordinatorStores, CoordinatorUnitOfWork } from "../ports/unit-of-work";
import { enqueueCommitMaintenance, wakeCommittedMaintenance } from "../maintenance/jobs";
import {
  decideNewEntryMutation,
  rejectStaleMutation,
  resolveMutationReplay,
  type EntryMutationDecision,
} from "../../domain/replication/entry-policy";
import { historyExpiry, type MutationOrigin } from "../../domain/replication/history-policy";
import { createMutationBatch } from "./persist-mutation";
import { planV2Commit, prepareV2Batch, type BatchItem } from "./commit-replay";
import type {
  CommitMutationBatchResult,
  Mutation,
  CommitResult,
} from "../../domain/replication/types";

type Dependencies = {
  blobLocks: BlobOperationLocks;
  blobExists: BlobExists;
  requireSessionAccess: (session: EntrySession) => void;
  unitOfWork: CoordinatorUnitOfWork<
    "entries" | "versions" | "blobs" | "blobReferences" | "state" | "maintenance"
  >;
  now: () => number;
  newId: () => string;
  reportError: ReportError;
  ensureMaintenanceArmed: () => Promise<void>;
};

export type Commit = ReturnType<typeof createCommit>;

export function createCommit({
  unitOfWork,
  requireSessionAccess,
  now: readTime,
  newId,
  reportError,
  ensureMaintenanceArmed,
  blobLocks,
  blobExists,
}: Dependencies) {
  function requireAccess(author: EntrySession, state: CoordinatorStores["state"]) {
    requireSessionAccess(author);
    const session = state.readSessionState();
    if (!session || session.vaultId !== author.vaultId)
      throw new Error("durable object vault id mismatch");
    return session;
  }

  function applyBatch(
    author: EntrySession,
    batch: readonly BatchItem[],
    origin: MutationOrigin,
    checkReference: CheckReference,
  ): CommitResult {
    const now = readTime();
    return unitOfWork.run((stores) => {
      // Access and entry heads may have changed during object preflight.
      const { currentCursor: initialCursor, versionHistoryRetentionDays } = requireAccess(
        author,
        stores.state,
      );
      const versionExpiresAt = historyExpiry(now, versionHistoryRetentionDays);
      const ids = batch.filter((item) => !item.duplicate).map((item) => item.mutation.entryId);
      const writes = createMutationBatch(stores, newId, ids);
      const results: CommitMutationBatchResult[] = [];
      let broadcastCursor: number | null = null;
      let gcAt: number | null = null;
      let highestResponseCursor: number | null = null;
      for (const { mutation, duplicate, rejection } of batch) {
        const current = duplicate ? null : writes.readEntry(mutation.entryId);
        const decision: EntryMutationDecision =
          resolveMutationReplay(mutation, current, duplicate) ??
          rejection ??
          rejectStaleMutation(mutation, current) ??
          decideNewEntryMutation({
            mutation,
            current,
            blob: checkReference(mutation, writes.references, now),
            cursor: broadcastCursor ?? initialCursor,
            author,
            now,
            versionExpiresAt,
            origin,
          });
        if (decision.status === "rejected") {
          results.push(decision);
          continue;
        }
        if (decision.status === "apply") {
          const deadline = writes.persist(decision);
          if (deadline !== null) gcAt = Math.min(gcAt ?? deadline, deadline);
          broadcastCursor = decision.result.cursor;
        }
        results.push(decision.result);
        highestResponseCursor = Math.max(highestResponseCursor ?? 0, decision.result.cursor);
      }

      if (broadcastCursor !== null) {
        writes.flush();
        stores.state.saveCommit(broadcastCursor, now);
        enqueueCommitMaintenance(stores, now, gcAt);
      }
      return { cursor: highestResponseCursor ?? initialCursor, results, broadcastCursor };
    });
  }

  async function commitBatch(
    author: EntrySession,
    batch: readonly BatchItem[],
    origin: MutationOrigin,
  ) {
    function plan() {
      requireAccess(author, unitOfWork.stores.state);
      return planV2Commit(unitOfWork.stores.entries, batch);
    }

    const initial = plan();
    if (initial.status === "replayed") return initial.result;
    const locked = commitBlobIds(initial.references);
    return blobLocks.run(locked, async (waited) => {
      // The previous lock owner may have just committed this very batch.
      let ids = locked;
      if (waited) {
        const current = plan();
        if (current.status === "replayed") return current.result;
        ids = commitBlobIds(current.references);
        for (const id of ids) {
          if (!locked.has(id)) throw new Error("commit reference was not locked");
        }
      }
      const check = await preflightCommitReferences(blobExists, author.vaultId, ids);
      return applyBatch(author, batch, origin, check);
    });
  }

  return async function commit(
    author: EntrySession,
    input: { mutations: Mutation[] },
    origin: MutationOrigin = "edit",
  ): Promise<CommitResult> {
    const result = await commitBatch(author, prepareV2Batch(input.mutations), origin);

    // The jobs are durable. A replay or coordinator restart can also repair a lost alarm.
    if (result.results.some((item) => item.status === "accepted")) {
      await wakeCommittedMaintenance(ensureMaintenanceArmed, author.vaultId, reportError);
    }
    return result;
  };
}
