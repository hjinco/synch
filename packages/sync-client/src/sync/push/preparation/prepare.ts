import { canSkipHash } from "../../state/entry/local";
import { isCurrentMutation } from "../selection/pending";
import type { SyncedEntryMetadata } from "../../content/content";
import type { SyncContentRuntime } from "../../content/content-runtime";
import { encryptedSyncBlobSize } from "../../crypto/crypto";
import { FileTransferLog } from "../../diagnostics/file-transfer";
import type { SyncTokenResponse } from "../../remote/access/client";
import { isPortableVaultPath } from "../../rules/portable-path";
import { SyncStateChangedError } from "../../errors";
import {
  syncStateCoordinator,
  withSyncState,
  type SyncStateSnapshot,
} from "../../state/concurrency/coordinator";
import { buildLocalFileUpsert } from "../../state/mutation/build";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { PendingMutationRow } from "../../store/records";
import { toCommitPayload } from "../commit/protocol";
import type { PreparePushMutationResult, PushMutationDeps, PushMutationStore } from "../types";
import { exceedsLimit, preparePayload, uploadSource, uploadWorkingBytes } from "./payload";
import { reusablePayload, stageBlob } from "../upload/stage";

export class PushMutationPreparer {
  private readonly contentRuntime: SyncContentRuntime;

  constructor(private readonly deps: PushMutationDeps) {
    this.contentRuntime = deps.contentRuntime;
  }

  async prepareMutationForCommit(
    store: PushMutationStore,
    token: SyncTokenResponse,
    mutation: PendingMutationRow,
    maxFileSizeBytes: number,
    onMetadataReady?: (metadata: SyncedEntryMetadata) => void,
  ): Promise<PreparePushMutationResult> {
    const syncCrypto = this.deps.syncCryptoContext;
    const metadata = await syncCrypto.decryptMetadata(
      mutation.encryptedMetadata,
      metadataContextFromPendingMutation(mutation),
    );

    onMetadataReady?.(metadata);

    if (this.deps.isDeviceMutationExcluded?.(metadata.path) || await this.deps.isExcludedAlias?.(metadata.path)) {
      // Reconciliation owns the local baseline and can see replacement files.
      return { kind: "deferred" };
    }

    if (this.deps.fileReader.isExcludedPath) {
      const disposition = await withSyncState(store, {
        entryIds: [mutation.entryId], paths: [metadata.path],
      }, async () => {
        const current = await store.getDirtyEntryMutation(mutation.entryId);
        if (!isCurrentMutation(current, mutation)) {
          return "retry";
        }
        const remote = await store.getRemoteStateById(mutation.entryId);
        for (const path of new Set([metadata.path, remote?.path])) {
          if (path && await this.deps.fileReader.isExcludedPath!(path)) {
            await store.clearDirtyEntryByMutationId(mutation.mutationId);
            await store.clearLocalState(mutation.entryId);
            return "deferred";
          }
        }
        return null;
      });
      if (disposition) return { kind: disposition };
    }

    if (mutation.op === "delete") {
      return {
        kind: "ready",
        commitPayload: toCommitPayload(mutation),
        metadata,
        localHash: null,
        encryptedBytes: null,
      };
    }

    if (!isPortableVaultPath(metadata.path)) {
      await this.blockUpsert(store, mutation, { reason: "incompatible_path" });
      return { kind: "blocked", reason: "incompatible_path" };
    }

    if (!mutation.blobId) {
      throw new Error(`Upsert mutation ${mutation.mutationId} is missing a blobId.`);
    }
    if (!mutation.hash) {
      throw new Error(`Upsert mutation ${mutation.mutationId} is missing a hash.`);
    }
    if (metadata.hash !== mutation.hash) {
      throw new Error(`Upsert mutation ${mutation.mutationId} metadata hash does not match.`);
    }

    const blobId = mutation.blobId;
    const path = metadata.path;
    const stat = await this.deps.fileReader.statFile?.(path);
    const fileSize = stat?.size ?? await this.getFileSize(store, mutation, path);
    // Use the same evidence as reconciliation before trusting a cached hash.
    if (stat && exceedsLimit(stat.size, maxFileSizeBytes)) {
      const local = await store.getLocalStateById(mutation.entryId);
      if (local?.path === path && local.hash === mutation.hash && canSkipHash(local, stat)) {
        await this.blockUpsert(store, mutation, {
          reason: "file_too_large", size: encryptedSyncBlobSize(stat.size), limit: maxFileSizeBytes,
        });
        return { kind: "blocked", reason: "file_too_large" };
      }
    }

    const source = uploadSource(this.deps, fileSize);
    const reservation = await this.contentRuntime.reserve(uploadWorkingBytes(source));
    let retained = false;
    const snapshot = syncStateCoordinator(store).watch();
    try {
      const transfer = new FileTransferLog(this.deps.diagnostics, "upload", metadata.path, fileSize);
      const reuse = reusablePayload(this.deps, token.vaultId, mutation, blobId, path);
      const payload = await preparePayload(this.deps, source, {
        path, blobId, expectedHash: mutation.hash, limit: maxFileSizeBytes, reuse, transfer, reservation,
      });
      if (payload.kind === "changed") {
        return await this.requeueChangedUpsert(store, mutation, path, payload, maxFileSizeBytes, snapshot);
      }
      const staged = payload.kind === "tooLarge" ? payload
        : await stageBlob(this.deps, transfer, token.vaultId, mutation, blobId, path, payload.encryptedBytes);
      if (staged.kind === "tooLarge") {
        await this.blockUpsert(store, mutation, {
          reason: "file_too_large",
          size: staged.size,
          limit: maxFileSizeBytes > 0 ? maxFileSizeBytes : null,
        });
        return { kind: "blocked", reason: "file_too_large" };
      }
      if (staged.kind === "quota") return { kind: "stopAfterBatch", reason: "storage_quota_exceeded" };

      retained = true;
      return {
        kind: "ready",
        transfer,
        release: () => reservation.release(),
        commitPayload: toCommitPayload(mutation),
        metadata,
        localHash: mutation.hash,
        // Only Markdown needs the encrypted payload after upload so it can be
        // retained as a remote merge base. Binary payloads have no local
        // consumer after the server has staged them.
        encryptedBytes: staged.encryptedBytes,
      };
    } catch (error) {
      if (error instanceof SyncStateChangedError) return { kind: "retry" };
      throw error;
    } finally {
      snapshot.dispose();
      if (!retained) reservation.release();
    }
  }

  private async getFileSize(
    store: PushMutationStore,
    mutation: PendingMutationRow,
    path: string,
  ): Promise<number | null> {
    if (this.deps.fileReader.getFileSize) {
      return await this.deps.fileReader.getFileSize(path);
    }

    return (await store.getEntryById(mutation.entryId))?.localSize ?? null;
  }

  private async blockUpsert(
    store: PushMutationStore,
    mutation: PendingMutationRow,
    block: { reason: "incompatible_path" } | { reason: "file_too_large"; size: number; limit: number | null },
  ): Promise<void> {
    await withSyncState(store, { entryIds: [mutation.entryId] }, async () => {
      const current = await store.getDirtyEntryMutation(mutation.entryId);
      if (!isCurrentMutation(current, mutation)) return;
      await store.updateDirtyEntry({
        ...mutation,
        status: "blocked",
        blockedReason: block.reason,
        blockedEncryptedSizeBytes: block.reason === "file_too_large" ? block.size : null,
        blockedMaxFileSizeBytes: block.reason === "file_too_large" ? block.limit : null,
      });
    });
  }

  private async requeueChangedUpsert(
    store: PushMutationStore,
    mutation: PendingMutationRow,
    path: string,
    { hash, size }: { hash: string; size: number },
    limit: number,
    snapshot: SyncStateSnapshot,
  ): Promise<PreparePushMutationResult> {
    return withSyncState<PreparePushMutationResult>(store, { entryIds: [mutation.entryId], paths: [path] }, async () => {
      const current = await store.getDirtyEntryMutation(mutation.entryId);
      if (!isCurrentMutation(current, mutation)) return { kind: "retry" };
      const existing = await store.getEntryById(mutation.entryId);
      const remote = await store.getRemoteStateById(mutation.entryId);
      const local = await store.getLocalStateById(mutation.entryId);
      const localPath = local?.path && local.path !== path && await this.deps.fileReader.areSameFilePaths?.(local.path, path)
        ? local.path : path;
      const update = await buildLocalFileUpsert({
        metadataCrypto: this.deps.syncCryptoContext,
        path,
        entryId: mutation.entryId,
        base: remote ?? {
          revision: mutation.baseRevision,
          deleted: false,
          blobId: mutation.baseBlobId ?? mutation.blobId,
          hash: mutation.baseHash ?? mutation.hash,
        },
        previousLocal: local ?? existing,
        hash,
      }, localPath, null);

      // Persist the verified size and replacement together. The old mtime
      // describes different bytes, so the next scan must refresh it.
      update.local.localSize = size;
      const blocked = exceedsLimit(size, limit);
      if (blocked) {
        update.dirty = {
          ...update.dirty, status: "blocked", blockedReason: "file_too_large",
          blockedEncryptedSizeBytes: encryptedSyncBlobSize(size), blockedMaxFileSizeBytes: limit,
        };
      }
      await store.applyReconcileEntryUpdates([update]);
      return blocked ? { kind: "blocked", reason: "file_too_large" } : { kind: "retry" };
    }, snapshot);
  }
}
