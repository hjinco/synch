import type { BlobOperationLocks } from "./operation-locks";
import { SyncCoordinatorApplicationError } from "../errors";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import { decideBlobStage, type BlobStageDecision } from "../../domain/blobs/policy";
import { isBlobPinned } from "../../domain/blobs/gc-policy";
import { accountForDeletedBlobs } from "./accounting";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { BlobObjectKeyBuilder, BlobObjectRepository } from "../ports/blob-objects";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { SyncTokenVerifier } from "../ports/token-verifier";
import type { VaultConnections } from "../ports/session";
import type { BlobGc } from "./gc";
import type { StorageChangeNotifications } from "../ports/health-store";

type Dependencies = {
	blobLocks: BlobOperationLocks;
	now: () => number;
	syncTokenService: SyncTokenVerifier;
	unitOfWork: CoordinatorUnitOfWork<"blobs" | "blobReferences" | "state">;
	gc: Pick<BlobGc, "scheduleAt">;
	socketService: Pick<VaultConnections, "closeAllSockets">;
	blobRepository: BlobObjectRepository;
	objectKeyBuilder: BlobObjectKeyBuilder;
	blobGracePeriodMs: number;
	healthService: StorageChangeNotifications;
};

export function createBlobOperations(deps: Dependencies) {
	async function stageBlob(
		token: string | null | undefined,
		vaultId: string,
		blobId: string,
		sizeBytes: number,
	): Promise<void> {
		await deps.syncTokenService.verifySyncToken(token, vaultId);

		await deps.blobLocks.run([blobId], async () => {
			const now = deps.now();
			const decision = deps.unitOfWork.run((stores) =>
				stageBlobRecord(stores, blobId, sizeBytes, now, now + deps.blobGracePeriodMs),
			);
			if (decision.kind === "rejected") throwBlobStageError(blobId, decision);

			if (decision.kind === "sync_paused") {
				deps.socketService.closeAllSockets(1013, "sync paused for vault repair");
				throw syncPausedError();
			}

			await deps.gc.scheduleAt(now + deps.blobGracePeriodMs, now);
			deps.healthService.notifyStorageStatusChanged();
		});
	}

	/** Internal compensation for an already authenticated upload. Revalidating the
	 * client's short-lived token here would prevent cleanup after slow transfers. */
	async function abortStagedBlob(vaultId: string, blobId: string): Promise<void> {
		if (deps.unitOfWork.stores.state.readVaultId() !== vaultId) {
			throw new SyncCoordinatorApplicationError("vault_mismatch");
		}
		// Another attempt may already have stored this object or still be uploading.
		// Keep its row, quota reservation, and grace deadline until GC can delete
		// the unreferenced object and its record together.
		const blob = deps.unitOfWork.stores.blobs.readBlob(blobId);
		if (blob?.state === "staged" && blob.deleteAfter !== null) {
			const now = deps.now();
			await deps.gc.scheduleAt(Math.max(now, blob.deleteAfter), now);
		}
	}

	async function deleteBlob(
		token: string | null | undefined,
		vaultId: string,
		blobId: string,
	): Promise<void> {
		await deps.syncTokenService.verifySyncToken(token, vaultId);
		await deps.blobLocks.run([blobId], async () => {
			if (deps.unitOfWork.stores.state.readSyncPause()) throw syncPausedError();
			const now = deps.now();
			const { blob, referenceFacts } = deps.unitOfWork.run((stores) => ({
				blob: stores.blobs.readBlob(blobId),
				referenceFacts: stores.blobReferences.read(blobId, now),
			}));
			if (blob && isBlobPinned(referenceFacts)) {
				return;
			}

			await deps.blobRepository.delete(deps.objectKeyBuilder.blobObjectKey(vaultId, blobId));
			if (blob) {
				deps.unitOfWork.run((stores) => {
					accountForDeletedBlobs(stores.state, stores.blobs.deleteBlobRecord(blobId));
				});
				await deps.healthService.scheduleSummaryFlush();
				deps.healthService.notifyStorageStatusChanged();
			}
		});
	}
	return { stage: stageBlob, abort: abortStagedBlob, delete: deleteBlob };
}

export function stageBlobRecord(
	stores: Pick<CoordinatorStores, "blobs" | "blobReferences" | "state">,
	blobId: string,
	sizeBytes: number,
	now: number,
	deleteAfter: number,
) {
	const pause = stores.state.readSyncPause();
	if (pause) return { kind: "sync_paused", reason: pause.reason } as const;
	const blob = stores.blobs.readBlob(blobId);
	if (!stores.state.readVaultId()) {
		throw new SyncCoordinatorApplicationError("sync_state_uninitialized", {
			message: "vault sync state is not initialized",
		});
	}
	const limits = stores.state.readVaultLimits();
	const decision = decideBlobStage({
		blobId,
		sizeBytes,
		now,
		staleAfterMs: STAGED_BLOB_STALE_MS,
		existing: blob,
		isPinned: blob ? isBlobPinned(stores.blobReferences.read(blobId, now)) : false,
		storageUsedBytes: stores.state.readStorageUsedBytes(),
		storageLimitBytes: limits.storageLimitBytes,
		maxFileSizeBytes: limits.maxFileSizeBytes,
	});
	if (decision.kind === "sync_paused") stores.state.pauseSync(now, decision.reason);
	if (decision.kind === "staged") {
		stores.blobs.persistStage(blobId, { sizeBytes, now, deleteAfter });
		if (decision.storageDeltaBytes > 0) stores.state.adjustStorageUsedBytes(decision.storageDeltaBytes);
	}
	return decision;
}

function syncPausedError() {
	return new SyncCoordinatorApplicationError("sync_paused");
}

function throwBlobStageError(
	blobId: string,
	decision: Extract<BlobStageDecision, { kind: "rejected" }>,
): never {
	switch (decision.code) {
		case "file_too_large":
			throw new SyncCoordinatorApplicationError("file_too_large", {
				message: `blob exceeds maximum file size of ${decision.maxFileSizeBytes} bytes`,
				maxFileSizeBytes: decision.maxFileSizeBytes,
				sizeBytes: decision.sizeBytes,
			});
		case "blob_already_live":
			throw new SyncCoordinatorApplicationError("blob_already_live", {
				message: `blob ${blobId} is already live`,
				blobId,
			});
		case "blob_size_changed":
			throw new SyncCoordinatorApplicationError("blob_size_changed", {
				message: `blob ${blobId} size changed between staged uploads`,
				blobId,
				previousSizeBytes: decision.previousSizeBytes,
				sizeBytes: decision.sizeBytes,
			});
		case "quota_exceeded":
			throw new SyncCoordinatorApplicationError("quota_exceeded", {
				message: `vault storage quota exceeded: ${decision.usedBytes + decision.sizeBytes}/${decision.storageLimitBytes} bytes`,
				storageLimitBytes: decision.storageLimitBytes,
				sizeBytes: decision.sizeBytes,
				usedBytes: decision.usedBytes,
			});
	}
}
