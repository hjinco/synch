import { planUpload } from "../planning/plan";
import { isAutoMergeTextPath } from "../../rules/text-merge-policy";
import { isPortableVaultPath } from "../../rules/portable-path";
import type { SyncedEntryMetadata } from "../../entries";
import { isCurrentMutation } from "../../store/mutation-version";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { SyncStateChangedError } from "../../errors";
import {
  syncStateCoordinator,
  withSyncState,
  type SyncStateSnapshot,
} from "../../state/concurrency/coordinator";
import { buildLocalFileUpsert } from "../../state/mutation/build";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { PendingMutationRow } from "../../store/records";
import { mutationContent, toCommitPayload } from "../commit/protocol";
import type { PreparePushMutationResult, PushMutationDeps, PushMutationStore } from "../types";
import type { ChangedContent } from "../../content-storage/payload";
import { checkStoredLimit, fileSizes } from "../../content-storage/sizes";
import { reserveContentUpload } from "../../content-storage/stage";

export class PushMutationPreparer {
  constructor(private readonly deps: PushMutationDeps) {}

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

    if (this.deps.isDeviceFileExcluded?.(metadata.path) || await this.deps.isExcludedAlias?.(metadata.path)) {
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
    const plaintextBytes = stat?.size ?? await this.getFileSize(store, mutation, path);
    // Use the same evidence as reconciliation before trusting a cached hash.
    const oversized = stat && checkStoredLimit(fileSizes(stat.size), maxFileSizeBytes);
    const plan = planUpload({
      mutation: mutationContent(mutation), path, stat: stat ?? null, oversized: !!oversized,
      local: oversized ? await store.getLocalStateById(mutation.entryId) : null,
    });
    if (oversized && plan.blockOversized) {
      await this.blockUpsert(store, mutation, {
        reason: "file_too_large", storedBytes: oversized.storedBytes, maxStoredBytes: maxFileSizeBytes,
      });
      return { kind: "blocked", reason: "file_too_large" };
    }

    const upload = await reserveContentUpload(this.deps, {
      vaultId: token.vaultId, blobId, encryptedMetadata: mutation.encryptedMetadata,
      path, plaintextBytes, expectedHash: mutation.hash, maxStoredBytes: maxFileSizeBytes,
      reuseBase: plan.reuseBase, retainCiphertext: isAutoMergeTextPath(path),
    });
    let retained = false;
    const snapshot = syncStateCoordinator(store).watch();
    try {
      const staged = await upload.stage();
      if (staged.kind === "changed") {
        return await this.requeueChangedUpsert(store, mutation, path, staged, maxFileSizeBytes, snapshot);
      }
      if (staged.kind === "tooLarge") {
        await this.blockUpsert(store, mutation, {
          reason: "file_too_large",
          storedBytes: staged.storedBytes,
          maxStoredBytes: maxFileSizeBytes > 0 ? maxFileSizeBytes : null,
        });
        return { kind: "blocked", reason: "file_too_large" };
      }
      if (staged.kind === "quota") return { kind: "stopAfterBatch", reason: "storage_quota_exceeded" };

      retained = true;
      return {
        kind: "ready",
        transfer: staged.transfer,
        release: upload.release,
        commitPayload: toCommitPayload(mutation),
        metadata,
        localHash: mutation.hash,
        encryptedBytes: staged.encryptedBytes,
      };
    } catch (error) {
      if (error instanceof SyncStateChangedError) return { kind: "retry" };
      throw error;
    } finally {
      snapshot.dispose();
      if (!retained) upload.release();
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
    block: { reason: "incompatible_path" } | { reason: "file_too_large"; storedBytes: number; maxStoredBytes: number | null },
  ): Promise<void> {
    await withSyncState(store, { entryIds: [mutation.entryId] }, async () => {
      const current = await store.getDirtyEntryMutation(mutation.entryId);
      if (!isCurrentMutation(current, mutation)) return;
      await store.updateDirtyEntry({
        ...mutation,
        status: "blocked",
        blockedReason: block.reason,
        blockedEncryptedSizeBytes: block.reason === "file_too_large" ? block.storedBytes : null,
        blockedMaxFileSizeBytes: block.reason === "file_too_large" ? block.maxStoredBytes : null,
      });
    });
  }

  private async requeueChangedUpsert(
    store: PushMutationStore,
    mutation: PendingMutationRow,
    path: string,
    { hash, sizes }: ChangedContent,
    maxStoredBytes: number,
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
      update.local.localSize = sizes.plaintextBytes;
      const blocked = checkStoredLimit(sizes, maxStoredBytes);
      if (blocked) {
        update.dirty = {
          ...update.dirty, status: "blocked", blockedReason: "file_too_large",
          blockedEncryptedSizeBytes: blocked.storedBytes, blockedMaxFileSizeBytes: maxStoredBytes,
        };
      }
      await store.applyReconcileEntryUpdates([update]);
      return blocked ? { kind: "blocked", reason: "file_too_large" } : { kind: "retry" };
    }, snapshot);
  }
}
