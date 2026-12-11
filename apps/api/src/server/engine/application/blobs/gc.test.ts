import { GC_BATCH_SIZE } from "./gc";
import { CoordinatorBlobGcQueries } from "../../adapters/sqlite/blob-gc-queries";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import type { PurgeInput } from "../../domain/replication/types";

afterEach(() => {
	vi.restoreAllMocks();
	closeAllTestSqliteCoordinators();
});

describe.each(["scheduled", "purge"] as const)("%s blob collection", (mode) => {
	async function prepare() {
		const clock = createTestRuntime();
		const { engine, upload, objects, blobStorage } = await createTestEngine({ runtime: clock, blobGracePeriodMs: 10 });
		const vaultId = author.vaultId;
		const purges: PurgeInput["entries"] = [];
		for (const [id, size] of [["a", 10], ["b", 20], ["pinned", 40]] as const) {
			await upload(id, size);
			if (mode === "purge" || id === "pinned") {
				await engine.entries.commit(author, { mutations: [{
					entryId: id, op: "upsert", blobId: id, mutationId: id, baseRevision: 0, encryptedMetadata: id,
				}] });
				if (id !== "pinned") {
					await engine.entries.commit(author, { mutations: [{
						entryId: id, op: "delete", blobId: null, mutationId: id + "-delete", baseRevision: 1, encryptedMetadata: "",
					}] });
					purges.push({ entryId: id, revision: 2 });
				}
			}
		}
		clock.advanceTo(111);
		const collect = () => mode === "scheduled" ? engine.blobs.runGc() : engine.entries.purge(vaultId, { entries: purges });
		const used = () => engine.vault.storageStatus().storageUsedBytes;
		return { engine, objects, blobStorage, upload, used, collect };
	}

	it.each(["success", "partial", "unavailable"] as const)("preserves objects and accounting across %s deletion and retry", async (failure) => {
		const { engine, objects, blobStorage, used, collect } = await prepare();
		const usageAtDelete: number[] = [];
		blobStorage.deleteMany.mockImplementationOnce(async (keys) => {
			usageAtDelete.push(used());
			if (failure === "unavailable") throw new Error("object store unavailable");
			const failedKeys = failure === "partial" ? ["vault-1/b"] : [];
			for (const key of keys) if (!failedKeys.includes(key)) objects.delete(key);
			return { failedKeys };
		});

		if (mode === "scheduled" && failure !== "success") {
			await expect(collect()).rejects.toThrow(failure === "partial" ? "blob_object_batch_delete_failed" : "object store unavailable");
		} else {
			await collect();
		}
		expect(usageAtDelete).toEqual([70]);
		const remaining = failure === "partial" ? ["b"] : failure === "unavailable" ? ["a", "b"] : [];
		expect([...objects].sort()).toEqual([...remaining, "pinned"].map((id) => "vault-1/" + id));
		expect(used()).toBe(failure === "partial" ? 60 : failure === "unavailable" ? 70 : 40);

		await engine.blobs.runGc();
		expect([...objects]).toEqual(["vault-1/pinned"]);
		expect(used()).toBe(40);
	});

	it.each(["commit", "upload"] as const)("protects a concurrent %s while object deletion is in flight", async (operation) => {
		const { engine, objects, blobStorage, upload, used, collect } = await prepare();
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		blobStorage.deleteMany.mockImplementationOnce(async (keys) => {
			started.resolve();
			await finish.promise;
			for (const key of keys) objects.delete(key);
			return { failedKeys: [] };
		});

		const collection = collect();
		await started.promise;
		const commit = () => engine.entries.commit(author, { mutations: [{
			entryId: "new", op: "upsert", blobId: "a", mutationId: "new", baseRevision: 0, encryptedMetadata: "new",
		}] });
		const write = operation === "commit" ? commit() : upload("a", 10);
		// An unrelated upload can finish while the object store is still deleting a and b.
		await upload("other", 5);
		finish.resolve();
		const [result] = await Promise.all([write, collection]);

		if (operation === "commit") {
			expect(result).toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
			expect(used()).toBe(45);
		} else {
			expect(objects.has("vault-1/a")).toBe(true);
			expect(used()).toBe(55);
			expect(await commit()).toMatchObject({ results: [{ status: "accepted" }] });
		}
	});

	it("rechecks candidates after waiting for a commit that already started preflight", async () => {
		const { engine, objects, blobStorage, upload, used, collect } = await prepare();
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(blobStorage, "exists").mockImplementationOnce(async (key) => {
			const exists = objects.has(key);
			started.resolve();
			await finish.promise;
			return exists;
		});
		const commit = engine.entries.commit(author, { mutations: [{
			entryId: "new", op: "upsert", blobId: "a", mutationId: "new", baseRevision: 0, encryptedMetadata: "new",
		}] });
		await started.promise;
		const collection = collect();
		await upload("other", 5);
		finish.resolve();
		await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
		await collection;
		expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith(["vault-1/b"]);
		expect([...objects].sort()).toEqual(["vault-1/a", "vault-1/other", "vault-1/pinned"]);
		expect(used()).toBe(55);
	});
});

it("keeps ciphertext referenced only by unexpired history, then collects it after expiry", async () => {
	const clock = createTestRuntime();
	const { engine, objects, upload } = await createTestEngine({ runtime: clock });
	await upload("blob", 7);
	const mutation = { entryId: "entry", mutationId: "add", op: "upsert" as const, baseRevision: 0, blobId: "blob", encryptedMetadata: "add" };
	await engine.entries.commit(author, { mutations: [mutation] });
	await engine.entries.commit(author, { mutations: [{ ...mutation, mutationId: "del", op: "delete", baseRevision: 1, blobId: null }] });
	const expiry = await engine.blobs.runGc();
	expect(expiry).toBe(100 + 86_400_000);
	expect([...objects]).toEqual(["vault-1/blob"]);
	clock.advanceTo(100 + 86_400_000);
	await engine.blobs.runGc();
	expect(objects.size).toBe(0);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("handles empty purge and GC after vault deletion", async () => {
	const { engine, blobStorage } = await createTestEngine();
	await engine.entries.purge(author.vaultId, { entries: [] });
	await engine.vault.purge(author.vaultId);
	await expect(engine.blobs.runGc()).resolves.toBeNull();
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
});

it("immediately collects only the purged history even when another blob is overdue", async () => {
	const clock = createTestRuntime();
	const { engine, upload, objects, blobStorage } = await createTestEngine({ runtime: clock, blobGracePeriodMs: 10 });
	await upload("abandoned", 5);
	await upload("history", 7);
	const entry = { entryId: "note", encryptedMetadata: "note" };
	await engine.entries.commit(author, { mutations: [
		{ ...entry, op: "upsert", mutationId: "add", baseRevision: 0, blobId: "history" },
		{ ...entry, op: "delete", mutationId: "delete", baseRevision: 1, blobId: null },
	] });
	clock.advanceTo(111);
	await engine.entries.purge(author.vaultId, { entries: [{ entryId: "note", revision: 2 }] });
	expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith(["vault-1/history"]);
	expect([...objects]).toEqual(["vault-1/abandoned"]);
	await engine.blobs.runGc();
	expect(objects.size).toBe(0);
});

it("bounds candidate queries and object deletion when purging a long entry history", async () => {
	const runtime = createTestRuntime();
	const now = runtime.now();
	const { engine, sqlite, objects, blobStorage } = await createTestEngine({ runtime });
	const count = GC_BATCH_SIZE + 1;
	sqlite.unitOfWork.run((stores) => {
		stores.entries.upsertEntry({
			entryId: "note", revision: count + 1, deleted: true, blobId: null, encryptedMetadata: "",
			updatedSeq: count + 1, updatedAt: now, updatedByUserId: author.userId,
			updatedByLocalVaultId: author.localVaultId, lastMutationId: "delete",
		});
		for (let revision = 1; revision <= count; revision++) {
			const blobId = `blob-${revision}`;
			objects.add(`vault-1/${blobId}`);
			stores.blobs.persistStage(blobId, { sizeBytes: 1, now, deleteAfter: now });
			stores.blobs.updateState(blobId, "pending_delete", now);
			stores.versions.insertEntryVersion({
				entryId: "note", versionId: `version-${revision}`, sourceRevision: revision, opType: "upsert",
				blobId, encryptedMetadata: "", reason: "before_restore", bucketStartMs: null, createdAt: now,
				expiresAt: now + 1, createdByUserId: author.userId, createdByLocalVaultId: author.localVaultId,
			});
		}
		stores.state.adjustStorageUsedBytes(count);
	});
	const select = vi.spyOn(CoordinatorBlobGcQueries.prototype, "listCollectibleBlobs");
	const result = await engine.entries.purge(author.vaultId, { entries: [{ entryId: "note", revision: count + 1 }] });

	expect(result.results).toEqual([{ entryId: "note", status: "accepted" }]);
	expect(select.mock.calls.map(([, , ids]) => ids?.length)).toEqual([GC_BATCH_SIZE, 1]);
	expect(blobStorage.deleteMany.mock.calls.map(([keys]) => keys.length)).toEqual([GC_BATCH_SIZE, 1]);
	expect(objects.size).toBe(0);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("keeps both vaults intact when GC names another vault", async () => {
	const clock = createTestRuntime();
	const { engine, upload, objects } = await createTestEngine({ runtime: clock, blobGracePeriodMs: 10 });
	await upload("blob", 7);
	objects.add("other/blob");
	clock.advanceTo(111);
	await expect(engine.blobs.runGc("other")).rejects.toMatchObject({ code: "vault_mismatch" });
	expect([...objects].sort()).toEqual(["other/blob", "vault-1/blob"]);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("rejects a misrouted purge before removing restorable history", async () => {
	const { engine, upload, objects } = await createTestEngine();
	await upload("blob", 7);
	const entry = { entryId: "note", encryptedMetadata: "note" };
	await engine.entries.commit(author, { mutations: [
		{ ...entry, op: "upsert", mutationId: "add", baseRevision: 0, blobId: "blob" },
		{ ...entry, op: "delete", mutationId: "delete", baseRevision: 1, blobId: null },
	] });
	const input = { entries: [{ entryId: "note", revision: 2 }] };
	await expect(engine.entries.purge("other", input)).rejects.toMatchObject({ code: "vault_mismatch" });
	expect([...objects]).toEqual(["vault-1/blob"]);
	expect(await engine.entries.purge(author.vaultId, input)).toMatchObject({ results: [{ status: "accepted" }] });
	expect(objects.size).toBe(0);
});

it("retries after object deletion succeeds but accounting rolls back", async () => {
	const clock = createTestRuntime();
	const { engine, sqlite, upload, objects } = await createTestEngine({ runtime: clock, blobGracePeriodMs: 10 });
	await upload("blob", 7);
	clock.advanceTo(110);
	sqlite.handle.exec(`CREATE TRIGGER fail_gc_accounting BEFORE UPDATE OF storage_used_bytes ON coordinator_state
		BEGIN SELECT RAISE(ABORT, 'accounting failed'); END`);

	await expect(engine.blobs.runGc()).rejects.toThrow("accounting failed");
	expect(objects.size).toBe(0);
	expect(sqlite.blobStore.readBlob("blob")).toMatchObject({ sizeBytes: 7 });
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
	sqlite.handle.exec("DROP TRIGGER fail_gc_accounting");
	await engine.blobs.runGc();
	expect(sqlite.blobStore.readBlob("blob")).toBeNull();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("keeps a GC deadline added while the alarm is finishing its previous batch", async () => {
	const clock = createTestRuntime();
	const { engine, objects, upload, alarm, scheduler, sqlite } = await createTestEngine({ runtime: clock, blobGracePeriodMs: 10 });
	await upload("first", 7);
	const due = alarm.getAlarm();
	if (due === null) throw new Error("expected a GC alarm");
	clock.advanceTo(due + 1);

	// Model an upload arriving during the asynchronous health alarm update.
	const defer = scheduler.defer.bind(scheduler);
	vi.spyOn(scheduler, "defer").mockImplementationOnce(async (key, at, now) => {
		expect(key).toBe("health_summary_flush");
		await defer(key, at, now);
		await upload("second", 9);
	});
	await engine.maintenance.run();
	expect([...objects]).toEqual(["vault-1/second"]);
	const next = sqlite.handle.exec<{ due_at: number }>(
		"SELECT due_at FROM maintenance_jobs WHERE key = 'blob_gc'",
	).one().due_at;
	expect(next).toBeGreaterThan(clock.now());
	expect(alarm.getAlarm()).toBeLessThanOrEqual(next);
	clock.advanceTo(next);
	await engine.maintenance.run();
	expect(objects.size).toBe(0);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});
