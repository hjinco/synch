import type { CoordinatorClient } from "../coordinator-client";
import { BlobTransferApplicationError } from "./errors";
import type { BlobStageInput, BlobDownloadInput, BlobCoordinator } from "./contracts";

type BlobTransport = Pick<CoordinatorClient, "stageBlob" | "abortStagedBlob" | "canReadBlob">;

export class BlobCoordinatorAdapter implements BlobCoordinator {
  constructor(private readonly coordinator: BlobTransport) {}

  canReadBlob({ vaultId, blobId, token }: BlobDownloadInput) {
    return this.coordinator.canReadBlob(vaultId, blobId, token ? "Bearer " + token : undefined);
  }

  async stageBlob(input: BlobStageInput): Promise<void> {
    const authorization = input.token ? `Bearer ${input.token}` : undefined;
    const response = await this.coordinator.stageBlob(
      input.vaultId,
      input.blobId,
      input.sizeBytes,
      authorization,
    );
    if (!response.ok) {
      throw await stageRejection(response);
    }
  }

  async abortStagedBlob(input: Pick<BlobStageInput, "vaultId" | "blobId">): Promise<void> {
    // Only callable through the internal coordinator namespace. The public
    // upload was authenticated before staging; compensation outlives its JWT.
    const response = await this.coordinator.abortStagedBlob(input.vaultId, input.blobId);
    if (!response.ok) throw new Error(`staged upload cleanup failed: ${response.status}`);
  }
}

async function stageRejection(response: Response): Promise<BlobTransferApplicationError> {
  const body = (await response.json().catch(() => null)) as {
    error?: unknown;
    reason?: unknown;
    message?: unknown;
  } | null;
  return new BlobTransferApplicationError("coordinator_stage_rejected", {
    reason:
      typeof body?.reason === "string"
        ? body.reason
        : typeof body?.error === "string"
          ? body.error
          : undefined,
    message: typeof body?.message === "string" ? body.message : undefined,
  });
}
