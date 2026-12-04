import type { FileSyncCallbacks } from "../../diagnostics/file-transfer";
import { SyncWorkProgress } from "../../diagnostics/work-progress";
import type { CommitMutationBatchResult, SyncRealtimeSession } from "../../remote/realtime/protocol";
import { withSyncState } from "../../state/concurrency/coordinator";
import type { AcceptedPushMutationRow, PendingMutationRow } from "../../store/records";
import type { SyncStore } from "../../store/ports";
import type { PreparedPushMutation } from "../types";
import { PushMutationCommitter } from "./committer";

export interface Committable {
  mutation: PendingMutationRow;
  prepared: PreparedPushMutation;
  path: string;
}

export async function commitBatch({
  session, store, remoteVaultKey, committable, mutationCommitter, assertUploadAllowed,
  callbacks, progress,
}: {
  session: Pick<SyncRealtimeSession, "commitMutations">;
  store: Pick<SyncStore, "getEntryById" | "getEntryByPath" | "applyAcceptedPushBatch">;
  remoteVaultKey: Uint8Array;
  committable: Committable[];
  mutationCommitter: Pick<PushMutationCommitter, "buildAcceptedPushMutation" | "forgetStagedBlob" | "forgetRemotelyStagedBlobIfMissing">;
  assertUploadAllowed: (path: string) => void;
  callbacks: FileSyncCallbacks;
  progress: Pick<SyncWorkProgress, "complete">;
}) {
  const accepted: Array<{ mutation: PendingMutationRow; acceptedCursor: number }> = [];
  let committed;
  try {
    await Promise.all(committable.flatMap(({ prepared }) => prepared.transfer ? [prepared.transfer.start("commit")] : []));
    for (const { path } of committable) assertUploadAllowed(path);
    committed = await session.commitMutations(
      committable.map(({ prepared }) => prepared.commitPayload),
    );
  } catch (error) {
    for (const { mutation, path, prepared } of committable) {
      prepared.transfer?.end("commit", false);
      callbacks.onFileSyncFailed?.({
        operation: mutation.op,
        path,
        reason: "commit_failed",
      });
    }
    throw error;
  }
  const resultsByMutationId = new Map(
    committed.results.map((result) => [result.mutationId, result]),
  );

  const acceptedPushMutations: AcceptedPushMutationRow[] = [];
  const rejectedPushMutations: Array<{
    mutation: PendingMutationRow;
    result: Extract<CommitMutationBatchResult, { status: "rejected" }>;
    path: string;
  }> = [];
  for (const { mutation, prepared, path } of committable) {
    const batchResult = resultsByMutationId.get(mutation.mutationId);
    prepared.transfer?.end("commit", batchResult?.status === "accepted");
    if (!batchResult) {
      throw new Error(`Commit batch did not include ${mutation.mutationId}.`);
    }

    if (batchResult.status === "accepted") {
      const acceptedPushMutation =
        mutationCommitter.buildAcceptedPushMutation(
          mutation,
          prepared,
          batchResult,
        );
      acceptedPushMutations.push(acceptedPushMutation);
      if (acceptedPushMutation.remoteBlobId) {
        // The coordinator made this blob live as part of accepting the
        // mutation. A replay after a local apply failure is idempotent,
        // and a redundant upload is rejected before reaching storage.
        mutationCommitter.forgetStagedBlob(acceptedPushMutation.remoteBlobId);
      }
      accepted.push({ mutation, acceptedCursor: batchResult.cursor });
      continue;
    }

    rejectedPushMutations.push({ mutation, result: batchResult, path });
  }

  try {
    if (acceptedPushMutations.length > 0) {
      await withSyncState(store, {
        entryIds: acceptedPushMutations.map((item) => item.mutation.entryId),
        paths: acceptedPushMutations.map((item) => item.metadata.path),
      }, async () => await store.applyAcceptedPushBatch(acceptedPushMutations, {
        remoteVaultKey,
      }));
    }
  } catch (error) {
    for (const { mutation, metadata } of acceptedPushMutations) {
      callbacks.onFileSyncFailed?.({
        operation: mutation.op,
        path: metadata.path,
        reason: "local_commit_failed",
      });
    }
    throw error;
  }
  progress.complete(acceptedPushMutations.map(({ mutation }) => mutation.mutationId));
  for (const { mutation, metadata, acceptedRevision } of acceptedPushMutations) {
    callbacks.onFileSyncCompleted?.({ operation: mutation.op, path: metadata.path, revision: acceptedRevision });
  }

  for (const { mutation, result } of rejectedPushMutations) {
    mutationCommitter.forgetRemotelyStagedBlobIfMissing(result, mutation.blobId);
  }

  return { accepted, rejected: rejectedPushMutations };
}
