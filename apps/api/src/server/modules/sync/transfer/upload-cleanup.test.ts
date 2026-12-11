import { BlobOperationLocks } from "../../../engine/application/blobs/operation-locks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { LocalDiskBlobObjectStorage } from "../../../../deploy/runtimes/node/local-disk-object-storage";
import { BlobTransferService } from "./service";
import { createBlobOperations } from "../../../engine/application/blobs/uploads";
import { createBlobGc } from "../../../engine/application/blobs/gc";
import {
	createSqliteCoordinator,
	closeAllTestSqliteCoordinators,
} from "../../../../../test/helpers/sqlite-coordinator";

let directory: string | undefined;
afterEach(() => {
	vi.restoreAllMocks();
	closeAllTestSqliteCoordinators();
	if (directory) rmSync(directory, { recursive: true, force: true });
});

it("retains a completed object after a failed retry until GC removes its object and accounting together", async () => {
	let time = 1_000;
	const now = () => time;
	const { unitOfWork, blobStore, healthStore } = await createSqliteCoordinator();
	directory = mkdtempSync(path.join(tmpdir(), "synch-upload-cleanup-"));
	const storage = new LocalDiskBlobObjectStorage(directory);
	const keys = {
		blobObjectKey: (vaultId: string, blobId: string) => `${vaultId}/${blobId}`,
		blobObjectKeyPrefix: (vaultId: string) => `${vaultId}/`,
	};
	const health = { scheduleSummaryFlush: vi.fn(async () => {}), notifyStorageStatusChanged: vi.fn() };
	const scheduler = { defer: vi.fn(async () => {}) };
	const blobLocks = new BlobOperationLocks();
	const gc = createBlobGc({blobLocks, now, reportError: () => {}, unitOfWork, blobStorage: storage, objectKeyBuilder: keys, maintenanceScheduler: scheduler, healthService: health});
	const verifier = { verifySyncToken: vi.fn(async () => ({
		sub: "user", displayName: "User", vaultId: "vault-1", localVaultId: "device", scope: "vault:sync" as const, iat: 0, exp: 10_000,
	})) };
	const blobs = createBlobOperations({blobLocks, now, syncTokenService: verifier, unitOfWork, gc, socketService: {closeAllSockets: vi.fn()}, blobRepository: storage, objectKeyBuilder: keys, blobGracePeriodMs: 100, healthService: health});
	const transfer = new BlobTransferService(verifier, {
		stageBlob: (input) => blobs.stage(input.token, input.vaultId, input.blobId, input.sizeBytes),
		abortStagedBlob: (input) => blobs.abort(input.vaultId, input.blobId),
	}, storage, keys);
	const upload = (text: string) => transfer.uploadBlob({
		vaultId: "vault-1", blobId: "blob", token: "token", declaredSizeBytes: 4,
		body: new Response(text).body!,
	});

	await upload("good");
	time = 1_010;
	await expect(upload("bad")).rejects.toMatchObject({ code: "size_mismatch" });
	expect(await new Response(await storage.download("vault-1/blob")).text()).toBe("good");
	expect(blobStore.readBlob("blob")).toMatchObject({ state: "staged", deleteAfter: 1_110 });
	expect(healthStore.readStorageStatus().storageUsedBytes).toBe(4);
	expect(scheduler.defer).toHaveBeenLastCalledWith("blob_gc", 1_110, 1_010);

	await gc.runGc("vault-1", { now: 1_109 });
	expect(await storage.exists("vault-1/blob")).toBe(true);
	await gc.runGc("vault-1", { now: 1_110 });
	expect(await storage.exists("vault-1/blob")).toBe(false);
	expect(blobStore.readBlob("blob")).toBeNull();
	expect(healthStore.readStorageStatus().storageUsedBytes).toBe(0);
});
