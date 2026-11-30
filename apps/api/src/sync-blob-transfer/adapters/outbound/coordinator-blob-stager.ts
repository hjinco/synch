import type { CoordinatorProxyRepository } from "../../../sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import { BlobTransferApplicationError } from "../../application/errors/blob-transfer-errors";
import type {
	BlobStageInput,
	CoordinatorBlobStager,
} from "../../application/ports/outbound/coordinator-blob-stager";

type BlobStageTransport = Pick<CoordinatorProxyRepository, "stageBlob" | "abortStagedBlob">;

export class CoordinatorBlobStagerAdapter implements CoordinatorBlobStager {
	constructor(private readonly coordinator: BlobStageTransport) {}

	async stageBlob(input: BlobStageInput): Promise<void> {
		const authorization = input.token ? `Bearer ${input.token}` : undefined;
		const response = await this.coordinator.stageBlob(input.vaultId, input.blobId, input.sizeBytes, authorization);
		if (!response.ok) {
			throw await stageRejection(response);
		}
	}

	async abortStagedBlob(
		input: Pick<BlobStageInput, "vaultId" | "blobId">,
	): Promise<void> {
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
