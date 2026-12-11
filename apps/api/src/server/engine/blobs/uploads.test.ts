import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createBlobObjectRepository,
	createTestCoordinatorState,
	createTestUnitOfWork,
} from "../../../../test/helpers/coordinator";
import type { SyncTokenVerifier } from "../connections/token-verifier";
import { DEFAULT_BLOB_GRACE_PERIOD_MS } from "./gc-policy";
import { STAGED_BLOB_STALE_MS } from "./policy";
import { createBlobOperations } from "./uploads";

function createUploadFixture(
	state = createTestCoordinatorState(),
	verifySyncToken = vi.fn<SyncTokenVerifier["verifySyncToken"]>(async () => ({
		sub: "user-1",
		vaultId: "vault-1",
		localVaultId: "local-vault-1",
		displayName: "User",
		exp: 200,
	})),
) {
	const socketService = { closeAllSockets: vi.fn() };
	const blobRepository = createBlobObjectRepository();
	const gc = { scheduleAt: vi.fn(async () => {}) };
	const healthService = {
		scheduleSummaryFlush: vi.fn(async () => {}),
		notifyStorageStatusChanged: vi.fn(),
	};
	const uploads = createBlobOperations({
		syncTokenService: { verifySyncToken },
		unitOfWork: createTestUnitOfWork(state),
		gc,
		socketService,
		blobRepository,
		objectKeyBuilder: {
			blobObjectKey: (vaultId, blobId) => `${vaultId}/${blobId}`,
			blobObjectKeyPrefix: (vaultId) => `${vaultId}/`,
		},
		blobGracePeriodMs: DEFAULT_BLOB_GRACE_PERIOD_MS,
		healthService,
	});
	return { uploads, verifySyncToken, socketService, blobRepository, gc, healthService };
}

afterEach(() => vi.useRealTimers());

describe("blob uploads", () => {
	it("schedules GC and notifies storage status after staging", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100);
		const state = createTestCoordinatorState();
		const { uploads, gc, healthService } = createUploadFixture(state);

		await uploads.stage("token", "vault-1", "blob-1", 100);

		const deleteAfter = 100 + DEFAULT_BLOB_GRACE_PERIOD_MS;
		expect(state.persistStage).toHaveBeenCalledWith("blob-1", {
			sizeBytes: 100, now: 100, deleteAfter,
		});
		expect(gc.scheduleAt).toHaveBeenCalledWith(deleteAfter, 100);
		expect(healthService.notifyStorageStatusChanged).toHaveBeenCalledOnce();
	});

	it("quarantines a referenced stale staged blob", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(STAGED_BLOB_STALE_MS + 1);
		const state = createTestCoordinatorState({
			readBlob: vi.fn(() => ({
				blob_id: "blob-stale",
				state: "staged" as const,
				size_bytes: 66_701,
				created_at: 0,
				last_uploaded_at: 0,
				delete_after: 1,
			})),
			read: vi.fn(() => ({ hasCurrentReference: true, hasRetainedHistory: false })),
		});
		const { uploads, socketService } = createUploadFixture(state);

		await expect(uploads.stage("token", "vault-1", "blob-stale", 66_701))
			.rejects.toMatchObject({ code: "sync_paused" });

		expect(state.pauseSync).toHaveBeenCalledWith(
			STAGED_BLOB_STALE_MS + 1,
			expect.stringContaining("blob-stale"),
		);
		expect(socketService.closeAllSockets).toHaveBeenCalledWith(1013, "sync paused for vault repair");
	});

	it("refuses new stages while a repair pause is active", async () => {
		const state = createTestCoordinatorState({
			readSyncPause: vi.fn(() => ({ pausedAt: 1, reason: "repair in progress" })),
		});
		const { uploads } = createUploadFixture(state);

		await expect(uploads.stage("token", "vault-1", "new-blob", 3))
			.rejects.toMatchObject({ code: "sync_paused" });
		expect(state.persistStage).not.toHaveBeenCalled();
	});

	it("retains an authenticated upload for GC even after its client token expires", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(50);
		const verifySyncToken = vi.fn<SyncTokenVerifier["verifySyncToken"]>()
			.mockRejectedValue(new Error("expired token"));
		const state = createTestCoordinatorState({
			readBlob: vi.fn(() => ({
				blob_id: "blob",
				state: "staged" as const,
				size_bytes: 3,
				created_at: 1,
				last_uploaded_at: 1,
				delete_after: 100,
			})),
		});
		const { uploads, gc } = createUploadFixture(state, verifySyncToken);

		await uploads.abort("vault-1", "blob");

		expect(verifySyncToken).not.toHaveBeenCalled();
		expect(state.deleteBlobRecord).not.toHaveBeenCalled();
		expect(state.adjustStorageUsedBytes).not.toHaveBeenCalled();
		expect(gc.scheduleAt).toHaveBeenCalledWith(100, 50);

		await expect(uploads.abort("other-vault", "blob"))
			.rejects.toMatchObject({ code: "vault_mismatch" });
	});

	it("skips explicit blob deletion when the blob is still referenced", async () => {
		const state = createTestCoordinatorState({
			readBlob: vi.fn(() => ({
				blob_id: "blob-1",
				state: "live" as const,
				size_bytes: 42,
				created_at: 1,
				last_uploaded_at: 1,
				delete_after: null,
			})),
			read: vi.fn(() => ({ hasCurrentReference: true, hasRetainedHistory: false })),
		});
		const { uploads, verifySyncToken, blobRepository } = createUploadFixture(state);

		await uploads.delete("token", "vault-1", "blob-1");

		expect(verifySyncToken).toHaveBeenCalledWith("token", "vault-1");
		expect(state.read).toHaveBeenCalledWith("blob-1", expect.any(Number));
		expect(blobRepository.delete).not.toHaveBeenCalled();
	});

	it("preserves the staged record when aborting an upload that became referenced", async () => {
		const state = createTestCoordinatorState({
			readBlob: vi.fn(() => ({
				blob_id: "blob-1",
				state: "staged" as const,
				size_bytes: 42,
				created_at: 1,
				last_uploaded_at: 1,
				delete_after: 100,
			})),
			read: vi.fn(() => ({ hasCurrentReference: true, hasRetainedHistory: false })),
		});
		const { uploads, blobRepository } = createUploadFixture(state);

		await uploads.abort("vault-1", "blob-1");

		expect(state.deleteBlobRecord).not.toHaveBeenCalled();
		expect(blobRepository.delete).not.toHaveBeenCalled();
	});

	it("reports quota errors with a stable code", async () => {
		const state = createTestCoordinatorState({
			readStorageUsedBytes: vi.fn(() => 100_000_000),
		});
		const { uploads } = createUploadFixture(state);

		await expect(uploads.stage("token", "vault-1", "blob-1", 42))
			.rejects.toMatchObject({ code: "quota_exceeded" });
	});

	it("preserves the existing conflict response code for blob conflicts", async () => {
		const now = Date.now();
		const state = createTestCoordinatorState({
			readBlob: vi.fn(() => ({
				blob_id: "blob-1",
				state: "staged" as const,
				size_bytes: 43,
				created_at: now,
				last_uploaded_at: now,
				delete_after: now + 1000,
			})),
		});
		const { uploads } = createUploadFixture(state);

		await expect(uploads.stage("token", "vault-1", "blob-1", 42))
			.rejects.toMatchObject({ code: "blob_size_changed" });
	});

	it("blocks explicit blob deletion while paused", async () => {
		const state = createTestCoordinatorState({
			readSyncPause: vi.fn(() => ({ pausedAt: 1, reason: "manual: stop" })),
		});
		const { uploads, blobRepository } = createUploadFixture(state);

		await expect(uploads.delete("token", "vault-1", "blob-1"))
			.rejects.toMatchObject({ code: "sync_paused" });
		expect(state.deleteBlobRecord).not.toHaveBeenCalled();
		expect(blobRepository.delete).not.toHaveBeenCalled();
	});
});
