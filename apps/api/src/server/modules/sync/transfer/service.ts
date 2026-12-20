import { uuid } from "../../../platform/uuid";
import type {
  BlobDownloadInput,
  BlobObjectKeyBuilder,
  BlobObjectStorage,
  BlobUploadInput,
  BlobUploadResponse,
  BlobCoordinator,
  DownloadBlob,
  UploadBlob,
} from "./contracts";
import { BlobTransferApplicationError } from "./errors";

export class BlobTransferService implements UploadBlob, DownloadBlob {
  constructor(
    private readonly tokenVerifier: {
      verifySyncToken(token: BlobUploadInput["token"], vaultId: string): Promise<unknown>;
    },
    private readonly coordinator: BlobCoordinator,
    private readonly blobStorage: Pick<BlobObjectStorage, "upload" | "download">,
    private readonly objectKeyBuilder: BlobObjectKeyBuilder,
  ) {}

  async uploadBlob(input: BlobUploadInput): Promise<BlobUploadResponse> {
    if (!uuid.safeParse(input.vaultId).success || !uuid.safeParse(input.blobId).success) {
      throw new BlobTransferApplicationError("invalid_id");
    }
    await this.tokenVerifier.verifySyncToken(input.token, input.vaultId);
    await this.coordinator.stageBlob({
      vaultId: input.vaultId,
      blobId: input.blobId,
      sizeBytes: input.declaredSizeBytes,
      token: input.token,
    });

    const objectKey = this.objectKeyBuilder.blobObjectKey(input.vaultId, input.blobId);
    let uploaded: { size: number; sizeMismatch: boolean };
    try {
      uploaded = await this.blobStorage.upload(objectKey, input.body, input.declaredSizeBytes);
    } catch (error) {
      await this.abortUpload(input);
      throw error;
    }

    if (uploaded.sizeMismatch || uploaded.size !== input.declaredSizeBytes) {
      await this.abortUpload(input);
      throw new BlobTransferApplicationError("size_mismatch", {
        declaredSizeBytes: input.declaredSizeBytes,
      });
    }

    return { ok: true, blobId: input.blobId };
  }

  private async abortUpload(input: BlobUploadInput): Promise<void> {
    try {
      await this.coordinator.abortStagedBlob({
        vaultId: input.vaultId,
        blobId: input.blobId,
      });
    } catch {
      // GC retains responsibility for leftover stages if the coordinator is
      // unavailable. Never replace the original transfer error with cleanup.
      console.warn("[blob-transfer] staged upload cleanup failed", {
        vaultId: input.vaultId,
        blobId: input.blobId,
      });
    }
  }

  async downloadBlob(input: BlobDownloadInput): Promise<ReadableStream<Uint8Array> | null> {
    if (!uuid.safeParse(input.vaultId).success || !uuid.safeParse(input.blobId).success) {
      throw new BlobTransferApplicationError("invalid_id");
    }
    await this.tokenVerifier.verifySyncToken(input.token, input.vaultId);
    if (!(await this.coordinator.canReadBlob(input))) return null;
    return this.blobStorage.download(
      this.objectKeyBuilder.blobObjectKey(input.vaultId, input.blobId),
    );
  }
}
