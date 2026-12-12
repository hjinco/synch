import { afterEach, expect, it, vi } from "vitest";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { closeAllTestSqliteCoordinators, DEFAULT_TEST_LIMITS } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture, createTestEngine } from "../../../../../test/helpers/vault-engine";
import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";

afterEach(() => {
	vi.restoreAllMocks();
	closeAllTestSqliteCoordinators();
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

it("reclaims a shared blob when the remaining history expires after purging the later version", async () => {
	const { engine, clock, sqlite, upload, limit, objects } = await createGcFixture();
	await limit(5);
	await upload("shared", 5);
	const firstExpiry = clock.now() + 86_400_000;
	for (const entryId of ["first", "second"]) {
		const entry = { entryId, encryptedMetadata: "meta" };
		await engine.entries.commit(author, { mutations: [
			{ ...entry, mutationId: "add", op: "upsert", baseRevision: 0, blobId: "shared" },
			{ ...entry, mutationId: "remove", op: "delete", baseRevision: 1, blobId: null },
		] });
		clock.advanceTo(clock.now() + 60_000);
	}
	await engine.maintenance.run();
	expect(sqlite.blobStore.readBlob("shared")?.deleteAfter).toBe(firstExpiry + 60_000);
	await engine.entries.purge(author, { entries: [{ entryId: "second", revision: 2 }] });
	expect(sqlite.blobStore.readBlob("shared")?.deleteAfter).toBe(firstExpiry);
	clock.advanceTo(firstExpiry - 1);
	await engine.maintenance.run();
	expect(await engine.blobs.canRead(author.vaultId, "shared")).toBe(true);
	clock.advanceTo(firstExpiry);
	await upload("replacement", 5);
	expect([...objects]).toEqual(["vault-1/replacement"]);
});

async function deletedNote() {
	const clock = createTestRuntime();
	const fixture = await createTestEngine({ runtime: clock });
	await fixture.upload("history", 7);
	const note = { entryId: "note", encryptedMetadata: "note" };
	await fixture.engine.entries.commit(author, { mutations: [
		{ ...note, op: "upsert", mutationId: "add", baseRevision: 0, blobId: "history" },
		{ ...note, op: "delete", mutationId: "del", baseRevision: 1, blobId: null },
	] });
	// Put the candidate aside until its original retention deadline.
	clock.advanceTo(30_100);
	await fixture.engine.maintenance.run();
	const purge = () => fixture.engine.entries.purge(author, { entries: [{ entryId: "note", revision: 2 }] });
	return { ...fixture, clock, purge };
}

it("blocks access to purged history until its object is removed and a new upload is staged", async () => {
	const { engine, purge, objects, upload, sqlite } = await deletedNote();
	expect(await engine.blobs.canRead(author.vaultId, "history")).toBe(true);
	await purge();
	const copy = () => engine.entries.commit(author, { mutations: [{
		entryId: "copy", op: "upsert", mutationId: "copy", baseRevision: 0, blobId: "history", encryptedMetadata: "copy",
	}] });
	expect(await engine.blobs.canRead(author.vaultId, "history")).toBe(false);
	await expect(copy()).resolves.toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
	expect(objects.has("vault-1/history")).toBe(true);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
	await expect(upload("history", 7)).rejects.toMatchObject({ code: "blob_already_live" });
	await engine.blobs.runGc();
	expect(objects.has("vault-1/history")).toBe(false);
	expect(sqlite.blobStore.readBlob("history")).toBeNull();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
	expect(await engine.blobs.canRead(author.vaultId, "history")).toBe(false);
	await upload("history", 7);
	expect(await engine.blobs.canRead(author.vaultId, "history")).toBe(true);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("persists an earlier deadline and leaves physical deletion to idle GC", async () => {
	const { clock, engine, purge, objects, sqlite, alarm, blobStorage } = await deletedNote();
	await expect(purge()).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
	expect(objects.has("vault-1/history")).toBe(true);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
	expect(sqlite.blobStore.readBlob("history")?.deleteAfter).toBe(clock.now());
	const due = clock.now() + 30_000;
	expect(alarm.getAlarm()).toBeLessThanOrEqual(due);
	clock.advanceTo(due);
	await engine.maintenance.run();
	expect(objects.size).toBe(0);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("reclaims a purged file under quota pressure before the idle deadline", async () => {
	const { engine, purge, objects, upload, blobStorage } = await deletedNote();
	await engine.vault.applyPolicy(author.vaultId, { ...DEFAULT_TEST_LIMITS, storageLimitBytes: 7 });
	await purge();
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
	await upload("new", 7);
	expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith(["vault-1/history"]);
	expect([...objects]).toEqual(["vault-1/new"]);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(7);
});

it("blocks an expired reference before the maintenance alarm removes its row", async () => {
	const { engine, clock, objects } = await deletedNote();
	clock.advanceTo(100 + 86_400_000);
	expect(await engine.blobs.canRead(author.vaultId, "history")).toBe(false);
	const result = await engine.entries.commit(author, { mutations: [{
		entryId: "copy", op: "upsert", mutationId: "copy", baseRevision: 0, blobId: "history", encryptedMetadata: "meta",
	}] });
	expect(result.results).toMatchObject([{ status: "rejected", code: "blob_not_found" }]);
	expect(objects.has("vault-1/history")).toBe(true);
});

it("rechecks a commit that started before the last history reference was purged", async () => {
	const { engine, purge, holdNextPreflight } = await deletedNote();
	const preflight = holdNextPreflight();
	const copy = engine.entries.commit(author, { mutations: [{
		entryId: "copy", op: "upsert", mutationId: "copy", baseRevision: 0, blobId: "history", encryptedMetadata: "copy",
	}] });
	await preflight.started;
	await purge();
	preflight.release();
	await expect(copy).resolves.toMatchObject({ results: [{ status: "rejected", code: "blob_not_found" }] });
	await engine.blobs.runGc();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
});

it("rolls back history deletion when the GC deadline cannot be saved", async () => {
	const { engine, purge, sqlite, objects } = await deletedNote();
	sqlite.handle.exec(`CREATE TRIGGER fail_deadline BEFORE INSERT ON maintenance_jobs
		WHEN NEW.key = 'blob_gc' BEGIN SELECT RAISE(ABORT, 'deadline unavailable'); END`);
	await expect(purge()).rejects.toThrow("deadline unavailable");
	expect(sqlite.unitOfWork.stores.versions.hasRestorableHistory("note", 30_100)).toBe(true);
	expect(sqlite.blobStore.readBlob("history")?.deleteAfter).toBeGreaterThan(30_100);
	expect(objects.has("vault-1/history")).toBe(true);
	sqlite.handle.exec("DROP TRIGGER fail_deadline");
	await expect(purge()).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	await engine.blobs.runGc();
	expect(objects.size).toBe(0);
});

it("purges long history with no storage calls and deletes its objects in bounded batches", async () => {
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
	const result = await engine.entries.purge(author, { entries: [{ entryId: "note", revision: count + 1 }] });

	expect(result.results).toEqual([{ entryId: "note", status: "accepted" }]);
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(count);
	await engine.blobs.runGc();
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(1);
	await engine.blobs.runGc();
	expect(blobStorage.deleteMany.mock.calls.map(([keys]) => keys.length)).toEqual([GC_BATCH_SIZE, 1]);
	expect(objects.size).toBe(0);
	expect(engine.vault.storageStatus().storageUsedBytes).toBe(0);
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
	await expect(engine.entries.purge({ ...author, vaultId: "other" }, input)).rejects.toMatchObject({ code: "vault_mismatch" });
	expect([...objects]).toEqual(["vault-1/blob"]);
	expect(await engine.entries.purge(author, input)).toMatchObject({ results: [{ status: "accepted" }] });
	await engine.blobs.runGc();
	expect(objects.size).toBe(0);
});

it("bounds expired history independently of the object count", async () => {
	const { sqlite, engine, clock } = await createGcFixture();
	sqlite.unitOfWork.run(stores => {
		stores.blobs.persistStage("source", { sizeBytes: 1, now: 100, deleteAfter: 200 });
		stores.blobs.updateState("source", "live", null);
		stores.state.adjustStorageUsedBytes(1);
		for (let i = 0; i <= GC_BATCH_SIZE; i++) {
			stores.versions.insertEntryVersion({
				entryId: "entry", versionId: String(i), sourceRevision: i + 1, opType: "upsert",
				blobId: "source", encryptedMetadata: "", reason: "before_restore", bucketStartMs: null,
				createdAt: 100, expiresAt: 110, createdByUserId: author.userId, createdByLocalVaultId: author.localVaultId,
			});
		}
		stores.maintenance.enqueueEarlier("blob_gc", 110, 100);
	});
	const counts = () => sqlite.handle.exec("SELECT count(*) AS history FROM entry_versions").one();
	clock.advanceTo(30_100);
	await engine.maintenance.run();
	expect(counts()).toEqual({ history: 1 });
	clock.advanceTo(31_100);
	await engine.maintenance.run();
	expect(counts()).toEqual({ history: 0 });
	expect(sqlite.blobStore.readBlob("source")?.state).toBe("live");
});
