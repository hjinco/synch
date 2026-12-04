import type { FileSyncCallbacks } from "../../diagnostics/file-transfer";
import { SyncWorkProgress } from "../../diagnostics/work-progress";
import type { SyncRealtimeSession } from "../../remote/realtime/protocol";
import type { DeviceFileExclusion } from "../../rules/vault-path-policy";
import { syncStateCoordinator, syncStateKeys, withSyncState } from "../../state/concurrency/coordinator";
import type { AcceptedPushMutationRow, PendingMutationRow } from "../../store/records";
import type { SyncStore } from "../../store/ports";
import { createAliasLookup } from "../../vault/path-aliases";
import type { SyncVaultPathAliases, SyncVaultScanner } from "../../vault/ports";
import type { PreparedPushMutation } from "../types";
import { isCurrentMutation } from "../selection/pending";
import type { RejectedCommit } from "./protocol";
import type { PushMutationCommitter } from "./committer";

export interface Committable {
  mutation: PendingMutationRow;
  prepared: PreparedPushMutation;
  path: string;
}

type DeleteStore = Pick<SyncStore, "getDirtyEntryMutation" | "getLocalStateByPath" | "listLocalStates">;
type Deferral = "restored" | "superseded" | "excluded";
type DeferMutation = (mutation: PendingMutationRow, path: string, reason: Deferral) => void;

async function verifyBatch(
  store: DeleteStore,
  batch: Committable[],
  lookupFile: SyncVaultScanner["lookupFile"],
  vault: SyncVaultPathAliases,
  isExcludedAlias: DeviceFileExclusion | undefined,
  defer: DeferMutation,
) {
  // A later storage lookup can yield to a local edit of an earlier entry.
  const snapshot = syncStateCoordinator(store).watch();
  const candidates: Committable[] = [];
  const deferred: Array<{ item: Committable; reason: Deferral }> = [];
  const aliasFor = createAliasLookup(vault, async () =>
    (await store.listLocalStates()).flatMap(local => local.path && !local.deleted ? [local.path] : []));
  const ownerPaths: string[] = [];
  try {
    for (const item of batch) {
      const { mutation, path } = item;
      if (mutation.op === "delete") {
        // A rename can legitimately reuse the deleted path. Only a different
        // tracked entry can own that replacement while this delete is pending.
        const present = await lookupFile?.(path);
        let owner = present ? await store.getLocalStateByPath(present.path) : null;
        if (present && !owner) {
          const alias = await aliasFor(present.path);
          if (alias) owner = await store.getLocalStateByPath(alias);
        }
        if (!isCurrentMutation(await store.getDirtyEntryMutation(mutation.entryId), mutation)) {
          deferred.push({ item, reason: "superseded" });
          continue;
        }
        if (present && (!owner || owner.entryId === mutation.entryId)) {
          deferred.push({ item, reason: "restored" });
          continue;
        }
        if (owner?.path) ownerPaths.push(owner.path);
      }
      candidates.push(item);
    }
    // Folder spelling can change without a rules update, including while
    // another deletion in this batch is being checked.
    const ready: Committable[] = [];
    for (const item of candidates) {
      if (await isExcludedAlias?.(item.path)) deferred.push({ item, reason: "excluded" });
      else ready.push(item);
    }
    const deletes = ready.filter(item => item.mutation.op === "delete");
    snapshot.assertCurrent(syncStateKeys({
      entryIds: deletes.map(item => item.mutation.entryId),
      paths: [...ownerPaths, ...deletes.map(item => item.path)],
    }));
    for (const { item, reason } of deferred) {
      item.prepared.transfer?.end("commit", false);
      defer(item.mutation, item.path, reason);
    }
    return ready;
  } finally {
    snapshot.dispose();
  }
}

export async function commitBatch({
  session, store, remoteVaultKey, committable, mutationCommitter, assertUploadAllowed,
  callbacks, progress, lookupFile, vault, isExcludedAlias, deferMutation,
}: {
  session: Pick<SyncRealtimeSession, "commitMutations">;
  store: DeleteStore & Pick<SyncStore, "getEntryById" | "getEntryByPath" | "applyAcceptedPushBatch">;
  remoteVaultKey: Uint8Array;
  committable: Committable[];
  mutationCommitter: Pick<PushMutationCommitter, "buildAcceptedPushMutation" | "forgetStagedBlob" | "forgetRemotelyStagedBlobIfMissing">;
  assertUploadAllowed: (path: string) => void;
  lookupFile?: SyncVaultScanner["lookupFile"];
  vault: SyncVaultPathAliases;
  isExcludedAlias?: DeviceFileExclusion;
  deferMutation: DeferMutation;
  callbacks: FileSyncCallbacks;
  progress: Pick<SyncWorkProgress, "complete">;
}) {
  const accepted: Array<{ mutation: PendingMutationRow; acceptedCursor: number }> = [];
  let committed;
  try {
    await Promise.all(committable.flatMap(({ prepared }) => prepared.transfer ? [prepared.transfer.start("commit")] : []));
    // Blob preparation and diagnostic flushes can outlive the original delete.
    // Check after both, including mutations persisted by an earlier session.
    if (isExcludedAlias || committable.some(item => item.mutation.op === "delete")) {
      committable = await verifyBatch(store, committable, lookupFile, vault, isExcludedAlias, deferMutation);
      if (!committable.length) return { accepted, rejected: [] };
    }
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
    result: RejectedCommit;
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
