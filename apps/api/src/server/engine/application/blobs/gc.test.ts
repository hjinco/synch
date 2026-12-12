import { afterEach, describe, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture, createTestEngine } from "../../../../../test/helpers/vault-engine";
import type { PurgeInput } from "../../domain/replication/types";

afterEach(() => {
	vi.restoreAllMocks();
	closeAllTestSqliteCoordinators();
});

describe.each(["abandoned upload", "purged history"] as const)("%s blob collection", (mode) => {
	async function prepare() {
		const fixture = await createGcFixture();
		const { clock, engine, upload } = fixture;
		const purges: PurgeInput["entries"] = [];
		for (const [id, size] of [["a", 10], ["b", 20], ["pinned", 40]] as const) {
			await upload(id, size);
			if (mode === "purged history" || id === "pinned") {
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
			const failedKeys = failure === "partial" ? ["vault-1/b"] : [];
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
		expect([...objects].sort()).toEqual([...remaining, "pinned"].map((id) => "vault-1/" + id));
		expect(usage()).toBe(failure === "partial" ? 60 : failure === "unavailable" ? 70 : 40);

		await engine.blobs.runGc();
		expect([...objects]).toEqual(["vault-1/pinned"]);
		expect(usage()).toBe(40);
	});

	it.each(["commit", "upload"] as const)("protects a concurrent %s while object deletion is in flight", async (operation) => {
		const { engine, objects, holdNextDeletion, upload, usage, collect } = await prepare();
		const deletion = holdNextDeletion();
		const collection = collect();
		await deletion.started;
		const commit = () => engine.entries.commit(author, { mutations: [{
			entryId: "new", op: "upsert", blobId: "a", mutationId: "new", baseRevision: 0, encryptedMetadata: "new",
		}] });
		try {
			if (operation === "commit") {
				await expect(commit()).resolves.toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
			} else {
				await expect(upload("a", 10)).rejects.toMatchObject({ code: "blob_already_live" });
			}
			await upload("other", 5);
			expect(usage()).toBe(75);
		} finally {
			deletion.release();
			await collection;
		}
		expect(usage()).toBe(45);
		expect(objects.has("vault-1/a")).toBe(false);
		await upload("a", 10);
		expect(usage()).toBe(55);
	});

	it("skips a key in commit preflight without delaying other deletions", async () => {
		const { engine, objects, blobStorage, upload, usage, collect, holdNextPreflight } = await prepare();
		const preflight = holdNextPreflight();
		const commit = engine.entries.commit(author, { mutations: [{
			entryId: "new", op: "upsert", blobId: "a", mutationId: "new", baseRevision: 0, encryptedMetadata: "new",
		}] });
		await preflight.started;
		await collect();
		await upload("other", 5);
		preflight.release();
		if (mode === "purged history") {
			await expect(commit).resolves.toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
		} else {
			await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
		}
		expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith(["vault-1/b"]);
		expect([...objects].sort()).toEqual(["vault-1/a", "vault-1/other", "vault-1/pinned"]);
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
	await upload("blob", 7);
	objects.add("other/blob");
	clock.advanceTo(111);
	await expect(engine.blobs.runGc("other")).rejects.toMatchObject({ code: "vault_mismatch" });
	expect([...objects].sort()).toEqual(["other/blob", "vault-1/blob"]);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("rejects a foreign vault purge without closing the local coordinator or deleting any prefix", async () => {
	const { engine, upload, objects } = await createGcFixture();
	objects.add("other/key");
	await upload("first", 1);
	await expect(engine.vault.purge("other")).rejects.toMatchObject({ code: "vault_mismatch" });
	await upload("second", 2);
	expect([...objects].sort()).toEqual(["other/key", "vault-1/first", "vault-1/second"]);
});

it("does not block a commit to a protected key behind a different object's deletion", async () => {
	const { engine, clock, upload, holdNextDeletion, objects } = await createGcFixture();
	await upload("old", 4);
	clock.advanceTo(110);
	await upload("readable", 3);
	const deletion = holdNextDeletion();
	const gc = engine.blobs.runGc();
	await deletion.started;
	const commit = engine.entries.commit(author, { mutations: [{
		entryId: "note", mutationId: "new", op: "upsert", baseRevision: 0, blobId: "readable", encryptedMetadata: "abc",
	}] });
	try {
		await new Promise<void>(resolve => setImmediate(resolve));
		expect(await engine.entries.listStates(author, { sinceCursor: 0, targetCursor: null, after: null, limit: 10 }))
			.toMatchObject({ entries: [{ blobId: "readable" }] });
	} finally {
		deletion.release();
		await gc;
	}
	await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	expect([...objects]).toEqual(["vault-1/readable"]);
});

it("retries after object deletion succeeds but accounting rolls back", async () => {
	const { clock, engine, sqlite, upload, objects } = await createGcFixture();
	await upload("blob", 7);
	clock.advanceTo(110);
	sqlite.handle.exec(`CREATE TRIGGER fail_gc_accounting BEFORE UPDATE OF storage_used_bytes ON coordinator_state
		BEGIN SELECT RAISE(ABORT, 'accounting failed'); END`);

	await expect(engine.blobs.runGc()).rejects.toThrow("accounting failed");
	expect(objects.size).toBe(0);
	expect(sqlite.blobStore.readBlob("blob")).toMatchObject({ state: "deleting", sizeBytes: 7 });
	await expect(upload("blob", 7)).rejects.toMatchObject({ code: "blob_already_live" });
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
	sqlite.handle.exec("DROP TRIGGER fail_gc_accounting");
	await engine.blobs.runGc();
	expect(sqlite.blobStore.readBlob("blob")).toBeNull();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
	await upload("blob", 7);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("retries an interrupted delete after restart and releases its key only after confirmation", async () => {
	const { engine, sqlite, clock, objects, usage, upload } = await createGcFixture();
	await upload("old", 8);
	// The previous process stopped after the claim, before it could settle.
	sqlite.blobStore.updateState("old", "deleting", 30_100);
	await expect(upload("old", 8)).rejects.toMatchObject({ code: "blob_already_live" });
	expect(await engine.blobs.canRead(author.vaultId, "old")).toBe(false);
	clock.advanceTo(60_100);
	await engine.maintenance.run();
	expect(objects.size).toBe(0);
	expect(usage()).toBe(0);
	expect(sqlite.blobStore.readBlob("old")).toBeNull();
	await upload("old", 8);
	expect(usage()).toBe(8);
});
