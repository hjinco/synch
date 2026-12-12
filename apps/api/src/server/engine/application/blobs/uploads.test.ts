import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { createMockCoordinatorSocketService } from "../../../../../test/helpers/coordinator";
import { closeAllTestSqliteCoordinators, DEFAULT_TEST_LIMITS } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import { STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";

afterEach(() => {
	vi.restoreAllMocks();
	closeAllTestSqliteCoordinators();
});

it("reserves storage, notifies connected clients and collects an abandoned upload", async () => {
	const clock = createTestRuntime();
	const sockets = createMockCoordinatorSocketService();
	const { engine, upload, objects, alarm } = await createTestEngine({ runtime: clock, socketGateway: sockets });
	await upload("blob", 100);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(100);
	clock.advanceTo(600);
	expect(sockets.broadcastStorageStatus).toHaveBeenCalledWith({
		storageStatus: { storageUsedBytes: 100, storageLimitBytes: DEFAULT_TEST_LIMITS.storageLimitBytes },
	});
	const due = alarm.getAlarm();
	if (due === null) throw new Error("abandoned upload has no alarm");
	clock.advanceTo(due);
	await engine.maintenance.run();
	expect(objects.size).toBe(0);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("quarantines a referenced stale staging record and blocks subsequent transfers", async () => {
	const clock = createTestRuntime();
	const sockets = createMockCoordinatorSocketService();
	const { engine, sqlite, objects, upload } = await createTestEngine({ runtime: clock, socketGateway: sockets });
	await upload("blob", 42);
	await engine.entries.commit(author, { mutations: [{
		entryId: "entry", mutationId: "m1", op: "upsert", blobId: "blob", baseRevision: 0, encryptedMetadata: "encrypted",
	}] });
	// Simulate a damaged vault with an existing entry pointing at a staged object.
	sqlite.blobStore.updateState("blob", "staged", 200);
	clock.advanceTo(101 + STAGED_BLOB_STALE_MS);
	await expect(engine.blobs.stage("token", author.vaultId, "blob", 42)).rejects.toMatchObject({ code: "sync_paused" });
	expect(engine.vault.readSyncPause(author.vaultId)?.reason).toContain("blob");
	expect(sockets.closeAllSockets).toHaveBeenCalledWith(1013, "sync paused for vault repair");
	await expect(engine.blobs.stage("token", author.vaultId, "new", 3)).rejects.toMatchObject({ code: "sync_paused" });
	await expect(engine.blobs.delete("token", author.vaultId, "blob")).rejects.toMatchObject({ code: "sync_paused" });
	await engine.blobs.abort(author.vaultId, "blob");
	expect([...objects]).toEqual(["vault-1/blob"]);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(42);
});

it("retains an authenticated upload when cancellation arrives after token expiry", async () => {
	let expired = false;
	const { engine, objects, upload } = await createTestEngine({
		createVerifier: () => ({
			verifySyncToken: async () => {
				if (expired) throw new Error("expired token");
				return { ...author, sub: author.userId, displayName: "user", exp: 200 };
			},
		}),
	});
	await upload("blob", 3);
	expired = true;
	await engine.blobs.abort(author.vaultId, "blob");
	await expect(engine.blobs.abort("other-vault", "blob")).rejects.toMatchObject({ code: "vault_mismatch" });
	expect([...objects]).toEqual(["vault-1/blob"]);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(3);
});

it("rejects a misrouted reservation before allocating storage", async () => {
	const { engine, sqlite } = await createTestEngine();
	await expect(engine.blobs.stage("token", "other", "blob", 5)).rejects.toMatchObject({ code: "vault_mismatch" });
	expect(sqlite.blobStore.readBlob("blob")).toBeNull();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("revalidates the upload token after waiting for quota cleanup", async () => {
	let expired = false;
	const clock = createTestRuntime();
	const { engine, upload, holdNextDeletion } = await createTestEngine({
		runtime: clock, blobGracePeriodMs: 10,
		createVerifier: () => ({
			verifySyncToken: async () => {
				if (expired) throw new Error("expired token");
				return { ...author, sub: author.userId, displayName: "user", exp: 200 };
			},
		}),
	});
	await engine.vault.applyPolicy(author.vaultId, { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 3 });
	await upload("old", 3);
	clock.advanceTo(110);
	const deletion = holdNextDeletion();
	const queued = upload("next", 3);
	await deletion.started;
	expired = true;
	deletion.release();
	await expect(queued).rejects.toThrow("expired token");
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("retries a transient alarm failure without reserving upload bytes twice", async () => {
	const { engine, upload, alarm } = await createTestEngine({ runtime: createTestRuntime(), blobGracePeriodMs: 10 });
	alarm.setAlarm.mockImplementationOnce(() => { throw new Error("alarm unavailable"); });
	await upload("blob", 9);
	expect(alarm.setAlarm).toHaveBeenCalledTimes(2);
	expect(alarm.getAlarm()).toBe(30_100);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(9);
});

it("keeps a referenced blob on explicit deletion", async () => {
	const { engine, upload, objects } = await createTestEngine();
	await upload("blob", 42);
	await engine.entries.commit(author, { mutations: [{
		entryId: "entry", mutationId: "m1", op: "upsert", blobId: "blob", baseRevision: 0, encryptedMetadata: "encrypted",
	}] });
	await engine.blobs.delete("token", author.vaultId, "blob");
	expect([...objects]).toEqual(["vault-1/blob"]);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(42);
});

it("rejects a size conflict or exhausted quota without increasing usage", async () => {
	const { engine, upload } = await createTestEngine();
	await engine.vault.applyPolicy(author.vaultId, { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 43 });
	await upload("blob", 43);
	await expect(engine.blobs.stage("token", author.vaultId, "blob", 42)).rejects.toMatchObject({ code: "blob_size_changed" });
	await expect(engine.blobs.stage("token", author.vaultId, "new", 1)).rejects.toMatchObject({ code: "quota_exceeded" });
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(43);
});
