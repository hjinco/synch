import { isCurrentMutation } from "../selection/pending";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import { withSyncState } from "../../state/concurrency/coordinator";
import { writeConflictCopy } from "../../conflict/conflict-file";
import {
  type CommitAcceptedResult,
  SyncRealtimeError,
} from "../../remote/realtime/protocol";
import type { AcceptedPushMutationRow, PendingMutationRow } from "../../store/records";
import { staleRevisionDirection, type RejectedCommit } from "./protocol";
import { isAutoMergeTextPath } from "../../conflict/text-merge-policy";
import type {
  PreparedPushMutation,
  PushConflictEvent,
  PushMutationRejectionResult,
  PushMutationDeps,
  PushMutationStore,
} from "../types";

export class PushMutationCommitter {
  constructor(private readonly deps: Pick<PushMutationDeps,
    "syncCryptoContext" | "fileReader" | "conflictFileWriter" | "onConflict" | "now" | "remotelyStagedBlobIds" | "blobRetryCache"
  >) {}

  async handleRejectedPreparedMutation(
    store: PushMutationStore,
    mutation: PendingMutationRow,
    rejected: RejectedCommit,
  ): Promise<PushMutationRejectionResult> {
    const ahead = staleRevisionDirection(rejected);
    if (ahead === "remote") return { status: "stale" };
    // Preserve the async boundary before cache cleanup even for non-conflict rejections.
    const event = await (ahead === "local" ? this.handleLocalAheadConflict(store, mutation) : null);
    if (event) return { status: "conflict", conflictsCreated: event.conflictPath ? 1 : 0 };

    this.forgetRemotelyStagedBlobIfMissing(rejected, mutation.blobId);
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

  private async handleLocalAheadConflict(
    store: PushMutationStore,
    mutation: PendingMutationRow,
  ): Promise<PushConflictEvent | null> {
    const metadata = await this.deps.syncCryptoContext.decryptMetadata(
      mutation.encryptedMetadata,
      metadataContextFromPendingMutation(mutation),
    );
    return await withSyncState(store, { entryIds: [mutation.entryId], paths: [metadata.path] }, async () => {
      const current = await store.getDirtyEntryMutation(mutation.entryId);
      if (!isCurrentMutation(current, mutation)) {
        return null;
      }
      const conflictPath =
        mutation.op === "upsert"
          ? await this.writeConflictCopy(
              metadata.path,
              await this.deps.fileReader.readBytes(metadata.path),
            )
          : null;

      await store.clearDirtyEntryByMutationId(mutation.mutationId);
      const event = {
        entryId: mutation.entryId,
        op: mutation.op,
        originalPath: metadata.path,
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

  forgetRemotelyStagedBlobIfMissing({ code }: RejectedCommit, blobId: string | null): void {
    if (blobId && (code === "blob_not_staged" || code === "blob_not_found")) {
      this.forgetStagedBlob(blobId);
    }
  }

  private async writeConflictCopy(path: string, bytes: Uint8Array): Promise<string> {
    const writer = this.deps.conflictFileWriter;
    if (!writer) {
      throw new Error("Conflict file writer is not configured.");
    }

    return await writeConflictCopy(writer, path, bytes, this.deps.now);
  }
}
