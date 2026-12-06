import { planRejection } from "../planning/plan";
import { isAutoMergeTextPath } from "../../rules/text-merge-policy";
import type { RejectionPlan } from "../planning/types";
import { isCurrentMutation } from "../../store/mutation-version";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import { withSyncState } from "../../state/concurrency/coordinator";
import { writeConflictCopy } from "../../conflict/conflict-file";
import {
  type CommitAcceptedResult,
  SyncRealtimeError,
} from "../../remote/realtime/protocol";
import type { AcceptedPushMutationRow, PendingMutationRow } from "../../store/records";
import { mutationContent, type RejectedCommit } from "./protocol";
import type {
  PreparedPushMutation,
  PushConflictEvent,
  PushMutationRejectionResult,
  PushMutationDeps,
  PushMutationStore,
} from "../types";

// WebSocket replies can contain invalid revision values. A comparison can
// clear a pending mutation, so only pass verified revisions to planRejection.
function readRevision(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export class PushMutationCommitter {
  constructor(private readonly deps: Pick<PushMutationDeps,
    "syncCryptoContext" | "fileReader" | "conflictFileWriter" | "onConflict" | "now" | "remotelyStagedBlobIds" | "blobRetryCache"
  >) {}

  async handleRejectedPreparedMutation(
    store: PushMutationStore,
    mutation: PendingMutationRow,
    rejected: RejectedCommit,
    path: string,
    action: RejectionPlan["action"],
  ): Promise<PushMutationRejectionResult> {
    if (action === "stale") return { status: "stale" };
    if (action === "conflict") {
      const event = await this.handleLocalAheadConflict(store, mutation, path);
      if (event) return { status: "conflict", conflictsCreated: event.conflictPath ? 1 : 0 };
    }
    if (action === "replace-base") {
      await this.replaceMissingBaseBlob(store, mutation, path);
      return { status: "retry" };
    }
    throw new SyncRealtimeError(rejected.code, rejected.message);
  }

  buildAcceptedPushMutation(
    mutation: PendingMutationRow,
    prepared: PreparedPushMutation,
    accepted: CommitAcceptedResult,
  ): AcceptedPushMutationRow {
    const metadata = prepared.metadata;

    const acceptedAt = Date.now();
    const remoteCacheBlob =
      mutation.op === "upsert" &&
      isAutoMergeTextPath(metadata.path) &&
      prepared.commitPayload.blobId &&
      prepared.encryptedBytes
        ? {
            blobId: prepared.commitPayload.blobId,
            hash: prepared.localHash,
            encryptedBytes: prepared.encryptedBytes,
            role: "remote" as const,
            refEntryId: mutation.entryId,
            cachedAt: acceptedAt,
          }
        : null;

    return {
      mutation,
      metadata,
      acceptedRevision: accepted.revision,
      remoteBlobId: mutation.op === "delete" ? null : prepared.commitPayload.blobId,
      localHash: mutation.op === "delete" ? null : prepared.localHash,
      acceptedAt,
      remoteCacheBlob,
    };
  }

  private async replaceMissingBaseBlob(store: PushMutationStore, mutation: PendingMutationRow, path: string) {
    const { entryId } = mutation;
    await withSyncState(store, { entryIds: [entryId], paths: [path] }, async () => {
      if (!isCurrentMutation(await store.getDirtyEntryMutation(entryId), mutation)) return;

      // The old ID may still be pinned by history. Bind the metadata to a fresh
      // ID and persist it before retrying so a restart cannot repeat the reuse.
      const replacement = { ...mutation, mutationId: crypto.randomUUID(), blobId: crypto.randomUUID() };
      const encryptedMetadata = await this.deps.syncCryptoContext.encryptMetadata(
        { path, hash: mutation.hash }, metadataContextFromPendingMutation(replacement),
      );
      const local = await store.getLocalStateById(entryId);
      await store.applyReconcileEntryUpdates([{
        entryId,
        dirty: { ...replacement, encryptedMetadata },
        local: local && local.blobId === mutation.blobId && local.hash === mutation.hash
          ? { ...local, blobId: replacement.blobId } : undefined,
      }]);
    });
  }

  private async handleLocalAheadConflict(
    store: PushMutationStore,
    mutation: PendingMutationRow,
    path: string,
  ): Promise<PushConflictEvent | null> {
    return await withSyncState(store, { entryIds: [mutation.entryId], paths: [path] }, async () => {
      const current = await store.getDirtyEntryMutation(mutation.entryId);
      if (!isCurrentMutation(current, mutation)) {
        return null;
      }
      const conflictPath =
        mutation.op === "upsert"
          ? await this.writeConflictCopy(
              path,
              await this.deps.fileReader.readBytes(path),
            )
          : null;

      await store.clearDirtyEntryByMutationId(mutation.mutationId);
      const event = {
        entryId: mutation.entryId,
        op: mutation.op,
        originalPath: path,
        conflictPath,
      };
      this.deps.onConflict?.(event);
      return event;
    });
  }

  forgetStagedBlob(blobId: string): void {
    this.deps.remotelyStagedBlobIds.delete(blobId);
    this.deps.blobRetryCache?.delete(blobId);
  }

  planRejectedCommit(
    mutation: PendingMutationRow,
    rejected: RejectedCommit & { details?: Pick<RejectedCommit, "expectedBaseRevision" | "receivedBaseRevision"> },
  ): RejectionPlan["action"] {
    const plan = planRejection({
      mutation: mutationContent(mutation), code: rejected.code,
      expected: readRevision(rejected.expectedBaseRevision ?? rejected.details?.expectedBaseRevision),
      received: readRevision(rejected.receivedBaseRevision ?? rejected.details?.receivedBaseRevision),
    });
    if (plan.forgetBlob && mutation.blobId) this.forgetStagedBlob(mutation.blobId);
    return plan.action;
  }

  private async writeConflictCopy(path: string, bytes: Uint8Array): Promise<string> {
    const writer = this.deps.conflictFileWriter;
    if (!writer) {
      throw new Error("Conflict file writer is not configured.");
    }

    return await writeConflictCopy(writer, path, bytes, this.deps.now);
  }
}
