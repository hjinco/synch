import { rejectOversizedMetadata } from "../../domain/replication/metadata-envelope";
import { MAX_COMMIT_MUTATIONS } from "../../domain/replication/v3-mutation";
import { check } from "../errors";
import { resolveMutationReplay } from "../../domain/replication/entry-policy";
import type {
  CommitMutationBatchResult,
  CommitResult,
  Mutation,
} from "../../domain/replication/types";
import type { EntryStore } from "../ports/entry-store";

export type BatchItem = {
  mutation: Mutation;
  duplicate: boolean;
  rejection: ReturnType<typeof rejectOversizedMetadata>;
};

type CommitPlan =
  | { status: "replayed"; result: CommitResult }
  | { status: "pending"; references: Mutation[] };

export function prepareV2Batch(mutations: readonly Mutation[]): BatchItem[] {
  // The internal RPC boundary can also supply a batch without a WebSocket decoder.
  check(
    Array.isArray(mutations) && mutations.length > 0 && mutations.length <= MAX_COMMIT_MUTATIONS,
    "invalid_mutations",
  );
  const seen = new Set<string>();
  return mutations.map((raw) => {
    check(
      raw &&
        typeof raw === "object" &&
        "blobId" in raw &&
        !("contentRef" in raw) &&
        !("transferId" in raw) &&
        !("versionId" in raw),
      "invalid_mutations",
    );
    const mutation = { ...raw, mutationId: raw.mutationId.trim() };
    const duplicate = seen.has(mutation.mutationId);
    seen.add(mutation.mutationId);
    return { mutation, duplicate, rejection: rejectOversizedMetadata(mutation) };
  });
}

/** V2 remembers only the last mutation of each entry. Resolve a replay-only
 * batch synchronously. Mixed batches must decide again in transaction order. */
export function planV2Commit(entries: EntryStore, batch: readonly BatchItem[]): CommitPlan {
  const ids = batch.filter((item) => !item.duplicate).map((item) => item.mutation.entryId);
  const heads = new Map(entries.readMutationHeads(ids).map((head) => [head.entryId, head]));
  const results: CommitMutationBatchResult[] = [];
  let cursor: number | null = null;
  const references: Mutation[] = [];
  for (const { mutation, duplicate, rejection } of batch) {
    const head = heads.get(mutation.entryId) ?? null;
    const replay = resolveMutationReplay(mutation, head, duplicate);
    if (replay?.status === "rejected") {
      results.push(replay);
      continue;
    }
    if (replay) {
      results.push(replay.result);
      cursor = Math.max(cursor ?? 0, replay.result.cursor);
    }

    if (rejection) continue;

    // Revisions only advance. A future base can become current while we
    // wait or after an earlier sibling, even if the ID matches right now.
    const revision = head?.revision ?? 0;
    if (mutation.baseRevision > revision || (!replay && mutation.baseRevision === revision)) {
      references.push(mutation);
    }
  }
  if (cursor !== null && results.length === batch.length) {
    return { status: "replayed", result: { cursor, results, broadcastCursor: null } };
  }
  return { status: "pending", references };
}
