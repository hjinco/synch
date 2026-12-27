import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/coordinator/sqlite";
import { author, createGcFixture, createTestEngine } from "../../../../../test/helpers/coordinator/vault-engine";
import type { PurgeInput } from "../../domain/replication/types";
import { staleStagedBlobReason, STAGED_BLOB_STALE_MS } from "../../domain/blobs/model";
import { maintenanceRetryDelayMs } from "../../domain/vault-health/deadlines";
import { DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS } from "../../domain/vault-health/health-policy";

afterEach(() => {
	vi.restoreAllMocks();
	closeAllTestSqliteCoordinators();
});

describe.each(["abandoned upload", "purged history"] as const)("%s blob collection", (mode) => {
	async function prepare() {
		const fixture = await createGcFixture();
		const { clock, engine, upload } = fixture;
		const purges: PurgeInput["entries"] = [];
		for (const [id, size] of [[testId("a"), 10], [testId("b"), 20], [testId("pinned"), 40]] as const) {
			await upload(id, size);
			if (mode === "purged history" || id === testId("pinned")) {
				await engine.entries.commit(author, { mutations: [{
					entryId: id, op: "upsert", blobId: id, mutationId: id, baseRevision: 0, encryptedMetadata: id,
				}] });
				if (id !== testId("pinned")) {
					await engine.entries.commit(author, { mutations: [{
						entryId: id, op: "delete", blobId: null, mutationId: testId(id + "-delete"), baseRevision: 1, encryptedMetadata: "",
					}] });
					purges.push({ entryId: id, revision: 2 });
				}
			}
		}
		clock.advanceTo(111);
		if (purges.length) await engine.entries.purge(author, { entries: purges });
		const collect = () => engine.blobs.runGc();
		return { ...fixture, collect };
	}

	it.each(["success", "partial", "unavailable"] as const)("preserves objects and accounting across %s deletion and retry", async (failure) => {
		const { engine, objects, blobStorage, usage, collect } = await prepare();
		const usageAtDelete: number[] = [];
		blobStorage.deleteMany.mockImplementationOnce(async (keys) => {
			usageAtDelete.push(usage());
			if (failure === "unavailable") throw new Error("object store unavailable");
			const failedKeys = failure === "partial" ? [testBlobKey("b")] : [];
			for (const key of keys) if (!failedKeys.includes(key)) objects.delete(key);
			return { failedKeys };
		});

		if (failure !== "success") {
			await expect(collect()).rejects.toThrow(failure === "partial" ? "blob_object_batch_delete_failed" : "object store unavailable");
		} else {
			await collect();
		}
		expect(usageAtDelete).toEqual([70]);
		const remaining = failure === "partial" ? ["b"] : failure === "unavailable" ? ["a", "b"] : [];
		expect([...objects].sort()).toEqual([...remaining, "pinned"].map(label => testBlobKey(label)).sort());
		expect(usage()).toBe(failure === "partial" ? 60 : failure === "unavailable" ? 70 : 40);

		await engine.blobs.runGc();
		expect([...objects]).toEqual([testBlobKey("pinned")]);
		expect(usage()).toBe(40);
	});

	it.each(["commit", "upload"] as const)("protects a concurrent %s while object deletion is in flight", async (operation) => {
		const { engine, objects, holdNextDeletion, upload, usage, collect } = await prepare();
		const deletion = holdNextDeletion();
		const collection = collect();
		await deletion.started;
		const commit = () => engine.entries.commit(author, { mutations: [{
			entryId: testId("new"), op: "upsert", blobId: testId("a"), mutationId: testId("new"), baseRevision: 0, encryptedMetadata: "new",
		}] });
		try {
			if (operation === "commit") {
				await expect(commit()).resolves.toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
			} else {
				await expect(upload(testId("a"), 10)).rejects.toMatchObject({ code: "blob_already_live" });
			}
			await upload(testId("other"), 5);
			expect(usage()).toBe(75);
		} finally {
			deletion.release();
			await collection;
		}
		expect(usage()).toBe(45);
		expect(objects.has(testBlobKey("a"))).toBe(false);
		await upload(testId("a"), 10);
		expect(usage()).toBe(55);
	});

	it("skips a key in commit preflight without delaying other deletions", async () => {
		const { engine, objects, blobStorage, upload, usage, collect, holdNextPreflight } = await prepare();
		const preflight = holdNextPreflight();
		const commit = engine.entries.commit(author, { mutations: [{
			entryId: testId("new"), op: "upsert", blobId: testId("a"), mutationId: testId("new"), baseRevision: 0, encryptedMetadata: "new",
		}] });
		await preflight.started;
		await collect();
		await upload(testId("other"), 5);
		preflight.release();
		if (mode === "purged history") {
			await expect(commit).resolves.toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
		} else {
			await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
		}
		expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("b")]);
		expect([...objects].sort()).toEqual([testBlobKey("a"), testBlobKey("other"), testBlobKey("pinned")].sort());
		expect(usage()).toBe(55);
		await collect();
		expect(usage()).toBe(mode === "purged history" ? 45 : 55);
	});
});

it("handles empty purge and GC after vault deletion", async () => {
	const { engine, blobStorage } = await createTestEngine();
	await engine.entries.purge(author, { entries: [] });
	await engine.vault.purge(author.vaultId);
	await expect(engine.blobs.runGc()).resolves.toBeNull();
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
});

it("keeps both vaults intact when GC names another vault", async () => {
	const { clock, engine, upload, objects } = await createGcFixture();
	await upload(testId("blob"), 7);
	objects.add(testBlobKey("blob", "other"));
	clock.advanceTo(111);
	await expect(engine.blobs.runGc(testId("other"))).rejects.toMatchObject({ code: "vault_mismatch" });
	expect([...objects].sort()).toEqual([testBlobKey("blob", "other"), testBlobKey("blob")].sort());
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("rejects a foreign vault purge without closing the local coordinator or deleting any prefix", async () => {
	const { engine, upload, objects } = await createGcFixture();
	objects.add(testBlobKey("key", "other"));
	await upload(testId("first"), 1);
	await expect(engine.vault.purge(testId("other"))).rejects.toMatchObject({ code: "vault_mismatch" });
	await upload(testId("second"), 2);
	expect([...objects].sort()).toEqual([testBlobKey("key", "other"), testBlobKey("first"), testBlobKey("second")].sort());
});

it("does not block a commit to a protected key behind a different object's deletion", async () => {
	const { engine, clock, upload, holdNextDeletion, objects } = await createGcFixture();
	await upload(testId("old"), 4);
	clock.advanceTo(110);
	await upload(testId("readable"), 3);
	const deletion = holdNextDeletion();
	const gc = engine.blobs.runGc();
	await deletion.started;
	const commit = engine.entries.commit(author, { mutations: [{
		entryId: testId("note"), mutationId: testId("new"), op: "upsert", baseRevision: 0, blobId: testId("readable"), encryptedMetadata: "abc",
	}] });
	try {
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(await engine.entries.listStates(author, { sinceCursor: 0, targetCursor: null, after: null, limit: 10 }))
			.toMatchObject({ entries: [{ blobId: testId("readable") }] });
	} finally {
		deletion.release();
		await gc;
	}
	await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	expect([...objects]).toEqual([testBlobKey("readable")]);
});

it("retries after object deletion succeeds but accounting rolls back", async () => {
	const { clock, engine, sqlite, upload, objects } = await createGcFixture();
	await upload(testId("blob"), 7);
	clock.advanceTo(110);
	sqlite.handle.exec(`CREATE TRIGGER fail_gc_accounting BEFORE UPDATE OF storage_used_bytes ON coordinator_state
		BEGIN SELECT RAISE(ABORT, 'accounting failed'); END`);

	await expect(engine.blobs.runGc()).rejects.toThrow("accounting failed");
	expect(objects.size).toBe(0);
	expect(sqlite.blobStore.readBlob(testId("blob"))).toMatchObject({ state: "deleting", sizeBytes: 7 });
	await expect(upload(testId("blob"), 7)).rejects.toMatchObject({ code: "blob_already_live" });
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
	sqlite.handle.exec("DROP TRIGGER fail_gc_accounting");
	await engine.blobs.runGc();
	expect(sqlite.blobStore.readBlob(testId("blob"))).toBeNull();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
	await upload(testId("blob"), 7);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("does not clear a stale blob pause while GC is waiting for the physical delete", async () => {
	const { engine, sqlite, clock, holdNextDeletion, upload } = await createGcFixture();
	const id = testId("held-gc");
	await upload(id, 48);
	clock.advanceTo(clock.now() + STAGED_BLOB_STALE_MS);
	sqlite.cursorStore.pauseSync(clock.now(), staleStagedBlobReason(id));
	const held = holdNextDeletion();
	const gc = engine.blobs.runGc();
	await held.started;
	try {
		expect(await engine.vault.repair(author.vaultId)).toMatchObject({
			status: "manual_repair_required", issue: "blob_deletion_pending",
		});
		expect(sqlite.cursorStore.readSyncPause()?.reason).toBe(staleStagedBlobReason(id));
	} finally {
		held.release();
		await gc;
	}
	expect(await engine.vault.repair(author.vaultId)).toMatchObject({ status: "repaired", pause: null });
});

it("publishes the final deletion even when GC fails after settling storage and its retry finds no work", async () => {
	const { engine, sqlite, clock, upload, statusWriter, alarm, usage } = await createGcFixture();
	await upload(testId("last"), 8);
	vi.spyOn(console, "error").mockImplementation(() => {});
	sqlite.handle.exec(`CREATE TRIGGER fail_gc_completion BEFORE UPDATE OF last_gc_at ON coordinator_state
		BEGIN SELECT RAISE(ABORT, 'completion failed'); END`);
	const due = alarm.getAlarm()!;
	clock.advanceTo(due);
	await engine.maintenance.run();
	expect(usage()).toBe(0);
	expect(alarm.getAlarm()).toBe(due + maintenanceRetryDelayMs(1));
	sqlite.handle.exec("DROP TRIGGER fail_gc_completion");
	clock.advanceTo(alarm.getAlarm()!);
	await engine.maintenance.run();
	expect(alarm.getAlarm()).toBe(due + DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS);
	clock.advanceTo(alarm.getAlarm()!);
	await engine.maintenance.run();
	expect(statusWriter.upsert).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ storageUsedBytes: 0, stagedBlobCount: 0 }), clock.now(),
	);
	expect(alarm.getAlarm()).toBeNull();
});

it("publishes storage after repair removes the only stale object without relying on a GC pass", async () => {
	const canApplyPolicy = vi.fn(async () => true);
	const { engine, sqlite, clock, upload, statusWriter } = await createGcFixture({ canApplyPolicy });
	const id = testId("stale");
	await upload(id, 8);
	clock.advanceTo(clock.now() + STAGED_BLOB_STALE_MS);
	sqlite.cursorStore.pauseSync(clock.now(), staleStagedBlobReason(id));
	expect(await engine.vault.repair(author.vaultId)).toMatchObject({ deletedStagedBlobCount: 1 });
	clock.advanceTo(clock.now() + 60_000);
	await engine.maintenance.run();
	expect(canApplyPolicy).not.toHaveBeenCalled();
	expect(statusWriter.upsert).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({ storageUsedBytes: 0, stagedBlobCount: 0 }), clock.now(),
	);
});

it("refreshes a stale summary when repair finishes while it is being published", async () => {
	const { engine, sqlite, clock, upload, statusWriter, scheduler } = await createGcFixture();
	const id = testId("concurrent-repair");
	await upload(id, 8);
	clock.advanceTo(clock.now() + STAGED_BLOB_STALE_MS);
	// The pending upload is still protected by the quiet window.
	await engine.blobs.canRead(author.vaultId, id);
	sqlite.cursorStore.pauseSync(clock.now(), staleStagedBlobReason(id));
	await scheduler.defer("health_summary_flush", clock.now(), clock.now());
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	statusWriter.upsert.mockImplementationOnce(() => {
		started.resolve();
		return release.promise;
	});
	const drain = engine.maintenance.run();
	await started.promise;
	try {
		expect(await engine.vault.repair(author.vaultId)).toMatchObject({ deletedStagedBlobCount: 1 });
	} finally {
		release.resolve();
		await drain;
	}
	clock.advanceTo(clock.now() + 60_000);
	await engine.maintenance.run();
	expect(statusWriter.upsert.mock.calls.map(([summary]) => summary.storageUsedBytes)).toEqual([8, 0]);
});

it("hands a failed repair deletion to scheduled GC without releasing its charge early", async () => {
	const { engine, sqlite, clock, alarm, objects, usage, upload, blobStorage } = await createGcFixture();
	const id = testId("stale");
	await upload(id, 8);
	clock.advanceTo(clock.now() + STAGED_BLOB_STALE_MS);
	sqlite.cursorStore.pauseSync(clock.now(), staleStagedBlobReason(id));
	const retryAt = clock.now() + maintenanceRetryDelayMs(1);
	vi.spyOn(blobStorage, "delete").mockRejectedValueOnce(new Error("unavailable"));
	await expect(engine.vault.repair(author.vaultId)).resolves.toMatchObject({
		issue: "blob_storage_delete_failed", deletedStagedBlobCount: 0, nextGcAt: retryAt,
	});
	expect(blobStorage.delete).toHaveBeenCalledExactlyOnceWith(testBlobKey("stale"));
	expect(sqlite.blobStore.readBlob(id)).toMatchObject({ state: "deleting", deleteAfter: retryAt });
	expect(await engine.vault.repair(author.vaultId)).toMatchObject({
		status: "manual_repair_required", issue: "blob_deletion_pending", pause: { reason: staleStagedBlobReason(id) },
	});
	// Drain the original overdue staging alarm. Only the retry should remain.
	await engine.maintenance.run();
	expect(alarm.getAlarm()).toBe(retryAt);
	clock.advanceTo(retryAt - 1);
	await engine.maintenance.run();
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
	expect(objects.has(testBlobKey("stale"))).toBe(true);
	expect(usage()).toBe(8);
	clock.advanceTo(retryAt);
	await engine.maintenance.run();
	expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("stale")]);
	expect(sqlite.blobStore.readBlob(id)).toBeNull();
	expect(objects.size).toBe(0);
	expect(usage()).toBe(0);
	expect(await engine.vault.repair(author.vaultId)).toMatchObject({ status: "repaired", pause: null });
});

it("retries an interrupted delete after restart and releases its key only after confirmation", async () => {
	const { engine, sqlite, clock, objects, usage, upload } = await createGcFixture();
	await upload(testId("old"), 8);
	// The previous process stopped after the claim, before it could settle.
	sqlite.blobStore.updateState(testId("old"), "deleting", 30_100);
	await expect(upload(testId("old"), 8)).rejects.toMatchObject({ code: "blob_already_live" });
	expect(await engine.blobs.canRead(author.vaultId, testId("old"))).toBe(false);
	clock.advanceTo(60_100);
	await engine.maintenance.run();
	expect(objects.size).toBe(0);
	expect(usage()).toBe(0);
	expect(sqlite.blobStore.readBlob(testId("old"))).toBeNull();
	await upload(testId("old"), 8);
	expect(usage()).toBe(8);
});

it("freezes expiry before an asynchronous policy check but starts retry backoff at claim time", async () => {
	const policy = Promise.withResolvers<boolean>();
	const { clock, engine, upload, sqlite, blobStorage } = await createGcFixture({
		canApplyPolicy: () => policy.promise,
	});
	await upload(testId("due"), 1);
	clock.advanceTo(101);
	await upload(testId("later"), 2);
	clock.advanceTo(110);
	blobStorage.deleteMany.mockResolvedValueOnce({ failedKeys: [testBlobKey("due")] });
	const pass = engine.blobs.runGc();
	clock.advanceTo(120);
	policy.resolve(true);
	await expect(pass).rejects.toThrow("blob_object_batch_delete_failed");
	expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("due")]);
	expect(sqlite.blobStore.readBlob(testId("due"))?.deleteAfter).toBe(120 + maintenanceRetryDelayMs(1));
	expect(sqlite.blobStore.readBlob(testId("later"))?.state).toBe("staged");
});

it("rechecks a reference added while the policy check is pending", async () => {
	const policy = Promise.withResolvers<boolean>();
	const checking = Promise.withResolvers<void>();
	const { engine, clock, upload, blobStorage, usage } = await createGcFixture({
		canApplyPolicy: () => { checking.resolve(); return policy.promise; },
	});
	const id = testId("reused");
	await upload(id, 7);
	clock.advanceTo(110);
	const pass = engine.blobs.runGc();
	await checking.promise;
	try {
		await expect(engine.entries.commit(author, { mutations: [{
			entryId: id, mutationId: id, op: "upsert", blobId: id, baseRevision: 0, encryptedMetadata: "note",
		}] })).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	} finally {
		policy.resolve(true);
		await pass;
	}
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
	expect(usage()).toBe(7);
});
