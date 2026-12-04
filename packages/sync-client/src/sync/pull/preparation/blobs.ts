import { FileTransferLog } from "../../diagnostics/file-transfer";
import type { SyncDiagnostics } from "../../diagnostics/types";
import type { ContentReservation, SyncContentRuntimeDeps } from "../../content/content-runtime";
import { createSyncCryptoContext, decryptSyncBlob, encryptedSyncBlobSize } from "../../crypto/crypto";
import type { SyncTokenResponse } from "../../remote/access/client";
import type { SyncBlobClient } from "../../remote/transfer/blob-client";
import type { SyncBlobStore } from "../../store/ports";
import type { SyncVaultAccess } from "../../vault/ports";
import { isAutoMergeTextPath } from "../../conflict/text-merge-policy";
import { type PlannedEntryState, type PreparedEntryBlob, requireBlobId } from "../types";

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
    plans: PlannedEntryState[],
    reservation: ContentReservation,
    checkSelection?: () => void,
  ): Promise<Map<PlannedEntryState, PreparedEntryBlob>> {
    const blobs = new Map<PlannedEntryState, PreparedEntryBlob>();
    for (const plan of plans) {
      const path = plan.finalPath;
      if (!path || plan.state.deleted) continue;
      if (plan.skipVaultWrite) {
        // Adopted bytes must still match the planned hash before becoming the merge base.
        if (plan.adoptedLocalEntry?.hashMatches && plan.adoptedLocalEntry.entry.path === path) {
          checkSelection?.();
          await this.prepareAdoptedLocalBase(store, plan, reservation);
        }
        continue;
      }

      checkSelection?.();
      const size = plan.state.blobSize;
      const fileSize = size == null ? null : Math.max(0, size - encryptedSyncBlobSize(0));
      const transfer = new FileTransferLog(this.deps.diagnostics, "download", path, fileSize);
      const content = await this.downloadAndVerifyEntryBlob(store, token, plan, transfer, reservation, checkSelection);
      blobs.set(plan, { plan, transfer, ...content });
    }
    return blobs;
  }

  private async prepareAdoptedLocalBase(
    store: SyncBlobStore,
    plan: PlannedEntryState,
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
    if (!isAutoMergeTextPath(path)) {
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
    plan: PlannedEntryState,
    transfer: FileTransferLog,
    reservation: ContentReservation,
    checkSelection?: () => void,
  ): Promise<Pick<PreparedEntryBlob, "bytes" | "journalCiphertext">> {
    const blobId = requireBlobId(plan.state);
    let journalCiphertext: Uint8Array | undefined;
    let encryptedForMerge: Uint8Array | undefined;
    let plaintext: Uint8Array;
    {
      const encrypted = await this.deps.blobClient.downloadBlob(token.vaultId, blobId, transfer, checkSelection);
      checkSelection?.();
      if (plan.state.blobSize != null && encrypted.byteLength !== plan.state.blobSize) {
        throw new Error(`Entry state ${plan.state.entryId} blob size does not match metadata.`);
      }
      transfer.observeFileSize(Math.max(0, encrypted.byteLength - encryptedSyncBlobSize(0)));
      reservation.retain(encrypted.byteLength * 3);
      plaintext = await transfer.run("decrypt", () =>
        decryptSyncBlob(this.deps.getRemoteVaultKey(), encrypted, { blobId }));
      if (plan.finalPath && isAutoMergeTextPath(plan.finalPath)) encryptedForMerge = encrypted;
      else if (!this.deps.vaultAdapter.atomicWrites) journalCiphertext = encrypted;
    }
    const hashed = await transfer.run("verify", async () => {
      const result = await this.deps.contentRuntime.hashAndReturnBytes(plaintext);
      if (result.hash !== plan.hash) {
        throw new Error(
          `Entry state ${plan.state.entryId}@${plan.state.revision} hash does not match metadata.`,
        );
      }
      return result;
    });
    if (encryptedForMerge) {
      await store.putBlob({
        blobId,
        hash: hashed.hash,
        encryptedBytes: encryptedForMerge,
        role: "remote",
        refEntryId: plan.state.entryId,
        cachedAt: Date.now(),
      });
    }

    return { bytes: hashed.bytes, journalCiphertext };
  }
}

export class PullLocalSnapshotChangedError extends Error {
  readonly code = "local_snapshot_changed" as const;

  constructor(readonly path: string) {
    super(`Local file changed while adopting remote entry: ${path}`);
    this.name = "PullLocalSnapshotChangedError";
  }
}
