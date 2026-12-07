import { FileTransferLog } from "../../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../../diagnostics/types";
import type { ContentReservation, SyncContentRuntimeDeps } from "../../content/content-runtime";
import { downloadSizes } from "../../content-storage/sizes";
import { downloadVerifiedContent } from "../../content-storage/read";
import { createSyncCryptoContext } from "../../crypto/crypto";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import type { SyncBlobClient } from "../../remote/transfer/blob-client";
import type { SyncBlobStore } from "../../store/ports";
import type { SyncVaultAccess } from "../../vault/ports";
import { type ContentPlan, type PlannedEntryState, type PreparedEntryBlob, requireBlobId } from "../types";

interface PullBlobPreparerDeps extends SyncContentRuntimeDeps {
  diagnostics?: SyncDiagnostics;
  getRemoteVaultKey: () => Uint8Array;
  vaultAdapter: SyncVaultAccess;
  blobClient: Pick<SyncBlobClient, "downloadBlob">;
}

export class PullBlobPreparer {
  constructor(private readonly deps: PullBlobPreparerDeps) {}

  async prepareGroupBlobs(
    store: SyncBlobStore,
    token: SyncTokenResponse,
    plans: ContentPlan[],
    reservation: ContentReservation,
    checkSelection?: () => void,
  ): Promise<Map<PlannedEntryState, PreparedEntryBlob>> {
    const blobs = new Map<PlannedEntryState, PreparedEntryBlob>();
    for (const plan of plans) {
      if (plan.content === "none" || plan.content === "reuse") continue;
      const path = plan.finalPath;
      if (!path) throw new Error("Missing path for pull content");
      checkSelection?.();
      if (plan.content === "adopt") {
        // Recheck adopted bytes before using them as the merge base.
        await this.prepareAdoptedLocalBase(store, plan, reservation);
        continue;
      }

      const storedBytes = plan.state.blobSize;
      const fileSize = storedBytes == null ? null : downloadSizes(storedBytes).plaintextBytesHint;
      const transfer = new FileTransferLog(this.deps.diagnostics, "download", path, fileSize);
      const content = await this.downloadAndVerifyEntryBlob(store, token, plan, transfer, reservation, checkSelection);
      blobs.set(plan, { plan, transfer, ...content });
    }
    return blobs;
  }

  private async prepareAdoptedLocalBase(
    store: SyncBlobStore,
    plan: ContentPlan,
    reservation: ContentReservation,
  ): Promise<void> {
    const path = plan.finalPath;
    const expectedHash = plan.hash;
    if (!path || !expectedHash) {
      throw new Error(
        `Adopted entry ${plan.state.entryId}@${plan.state.revision} is missing local content metadata.`,
      );
    }

    if (!(await this.deps.vaultAdapter.exists(path))) {
      throw new PullLocalSnapshotChangedError(path);
    }

    const size = await this.deps.vaultAdapter.getFileSize(path);
    if (!plan.cacheBase) {
      const hash = await this.deps.contentRuntime.hashFile(path, size, () => this.deps.vaultAdapter.readBytes(path), reservation);
      if (hash !== expectedHash) throw new PullLocalSnapshotChangedError(path);
      return;
    }
    const hashed = await this.deps.contentRuntime.readAndHash(
      size,
      async () => await this.deps.vaultAdapter.readBytes(path),
      reservation,
    );
    if (hashed.hash !== expectedHash) {
      throw new PullLocalSnapshotChangedError(path);
    }

    const blobId = requireBlobId(plan.state);
    const syncCrypto = createSyncCryptoContext(this.deps.getRemoteVaultKey());
    try {
      await store.putBlob({
        blobId,
        hash: expectedHash,
        encryptedBytes: await syncCrypto.encryptBlob(hashed.bytes, { blobId }),
        role: "remote",
        refEntryId: plan.state.entryId,
        cachedAt: Date.now(),
      });
    } finally {
      syncCrypto.dispose();
    }
  }

  private async downloadAndVerifyEntryBlob(
    store: SyncBlobStore,
    token: SyncTokenResponse,
    plan: ContentPlan,
    transfer: FileTransferLog,
    reservation: ContentReservation,
    checkSelection?: () => void,
  ): Promise<Pick<PreparedEntryBlob, "bytes" | "journalCiphertext">> {
    const blobId = requireBlobId(plan.state);
    const { entryId, revision, blobSize } = plan.state;
    const content = await downloadVerifiedContent(this.deps, {
      vaultId: token.vaultId, blobId, expectedHash: plan.hash,
      hashError: `Entry state ${entryId}@${revision} hash does not match metadata.`,
      sizeHint: blobSize == null ? undefined : {
        storedBytes: blobSize, error: `Entry state ${entryId} blob size does not match metadata.`,
      },
      ciphertext: plan.cacheBase ? { mergeBaseFor: entryId } : this.deps.vaultAdapter.atomicWrites ? "discard" : "journal",
      transfer, reservation, checkSelection,
    });
    if (content.mergeBase) await store.putBlob({ ...content.mergeBase, cachedAt: Date.now() });
    return { bytes: content.bytes, journalCiphertext: content.journalCiphertext };
  }
}

export class PullLocalSnapshotChangedError extends Error {
  readonly code = "local_snapshot_changed" as const;

  constructor(readonly path: string) {
    super(`Local file changed while adopting remote entry: ${path}`);
    this.name = "PullLocalSnapshotChangedError";
  }
}
