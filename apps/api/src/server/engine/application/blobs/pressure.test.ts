import { afterEach, expect, it, vi } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import { GC_BATCH_SIZE } from "../../domain/blobs/gc-policy";

afterEach(() => {
	vi.restoreAllMocks();
	closeAllTestSqliteCoordinators();
});

const listPage = { sinceCursor: 0, targetCursor: null, after: null, limit: 10 };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

it("retries a reservation once after reclaiming only overdue, unprotected bytes", async () => {
	const { engine, clock, limit, usage, upload, objects } = await createGcFixture();
	await limit(10);
	await upload("old", 6);
	await upload("pinned", 2);
	await engine.entries.commit(author, { mutations: [{
		entryId: "note", mutationId: "m", op: "upsert", baseRevision: 0, blobId: "pinned", encryptedMetadata: "abc",
	}] });
	clock.advanceTo(111);
	await upload("recent", 2);
	await upload("new", 6);
	expect([...objects].sort()).toEqual(["vault-1/new", "vault-1/pinned", "vault-1/recent"]);
	expect(usage()).toBe(10);
	await expect(upload("overspend", 1)).rejects.toMatchObject({ code: "quota_exceeded" });
});

it("rechecks quota pressure when a scheduled pass yields to the arriving upload", async () => {
	const policy = Promise.withResolvers<boolean>();
	const checking = Promise.withResolvers<void>();
	const { engine, clock, limit, upload, objects } = await createGcFixture({
		canApplyPolicy: async () => { checking.resolve(); return policy.promise; },
	});
	await limit(5);
	await upload("old", 5);
	clock.advanceTo(30_100);
	const maintenance = engine.maintenance.run();
	await checking.promise;
	const replacement = upload("new", 5);
	// Allow the reservation to join the running pass while its policy check is pending.
	await turn();
	policy.resolve(true);
	await Promise.all([maintenance, replacement]);
	expect([...objects]).toEqual(["vault-1/new"]);
});

it("can reclaim more than one page for a reservation", async () => {
	const { clock, limit, upload, usage, blobStorage } = await createGcFixture();
	await limit(GC_BATCH_SIZE + 1);
	for (let i = 0; i <= GC_BATCH_SIZE; i++) await upload("old-" + i, 1);
	clock.advanceTo(111);
	await upload("large", GC_BATCH_SIZE + 1);
	expect(blobStorage.deleteMany.mock.calls.map(([keys]) => keys.length)).toEqual([GC_BATCH_SIZE, 1]);
	expect(usage()).toBe(GC_BATCH_SIZE + 1);
});

it("stops after eight pressure passes and leaves the last page for idle cleanup", async () => {
	const { clock, limit, upload, engine, sqlite, blobStorage, usage } = await createGcFixture();
	const total = 8 * GC_BATCH_SIZE + 1;
	await limit(total);
	sqlite.unitOfWork.run(stores => {
		for (let i = 0; i < total; i++) {
			stores.blobs.persistStage("old-" + i, { now: 100, deleteAfter: 110, sizeBytes: 1 });
		}
		stores.state.adjustStorageUsedBytes(total);
		stores.maintenance.enqueueEarlier("blob_gc", 110, 100);
	});
	clock.advanceTo(110);
	await expect(upload("too-soon", total)).rejects.toMatchObject({ code: "quota_exceeded" });
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(8);
	expect(usage()).toBe(1);
	clock.advanceTo(30_110);
	await engine.maintenance.run();
	expect(usage()).toBe(0);
});

it("spends only confirmed bytes after partial deletion and respects backoff for the rest", async () => {
	const { clock, limit, upload, usage, objects, blobStorage } = await createGcFixture();
	await limit(10);
	await upload("confirmed", 4);
	await upload("failed", 6);
	clock.advanceTo(110);
	blobStorage.deleteMany.mockImplementationOnce(async () => {
		objects.delete("vault-1/confirmed");
		return { failedKeys: ["vault-1/failed"] };
	});
	await upload("fits", 4);
	expect(usage()).toBe(10);
	await expect(upload("excess", 1)).rejects.toMatchObject({ code: "quota_exceeded" });
	expect([...objects].sort()).toEqual(["vault-1/failed", "vault-1/fits"]);
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
});

it("admits only one of two competing reservations for the same reclaimed bytes", async () => {
	const { clock, limit, upload, usage, objects, blobStorage } = await createGcFixture();
	await limit(5);
	await upload("expired", 5);
	clock.advanceTo(110);
	const attempts = await Promise.allSettled([upload("one", 5), upload("two", 5)]);
	expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
	expect(attempts.find(a => a.status === "rejected")).toMatchObject({ reason: { code: "quota_exceeded" } });
	expect(usage()).toBe(5);
	expect(objects.size).toBe(1);
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
});

it("drains an admitted commit, then holds new sync work in only the pressured vault", async () => {
	const { engine, clock, upload, limit, usage, blobStorage, holdNextDeletion, holdNextPreflight } = await createGcFixture();
	const other = await createGcFixture();
	await limit(10);
	await upload("expired", 6);
	await upload("committing", 4);
	clock.advanceTo(111);
	const preflight = holdNextPreflight();
	const mutation = { entryId: "a", mutationId: "a", op: "upsert" as const, baseRevision: 0, blobId: "committing", encryptedMetadata: "a" };
	const commit = engine.entries.commit(author, { mutations: [mutation] });
	await preflight.started;
	const deletion = holdNextDeletion();
	const allocation = upload("new", 5);
	await turn();
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();

	const finished = vi.fn();
	const pending = Promise.all([
		engine.entries.listStates(author, listPage).then(finished),
		engine.entries.listDeleted(author, { before: null, limit: 10 }).then(finished),
		engine.entries.listVersions(author, { entryId: "a", before: null, limit: 10 }).then(finished),
		engine.entries.commit(author, { mutations: [{ ...mutation, mutationId: "b", entryId: "b" }] }).then(finished),
		engine.entries.purge(author, { entries: [] }).then(finished),
		engine.entries.restore(author, { restores: [] }).then(finished),
		engine.blobs.canRead(author.vaultId, "committing", "token").then(finished),
		upload("small", 1).then(finished),
	]);
	await other.upload("unrelated", 1);
	await turn();
	expect(finished).not.toHaveBeenCalled();
	preflight.release();
	await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	await deletion.started;
	expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith(["vault-1/expired"]);
	expect(finished).not.toHaveBeenCalled();
	deletion.release();
	await Promise.all([allocation, pending]);
	expect(finished).toHaveBeenCalledTimes(8);
	expect(usage()).toBe(10);
});

it("releases the gate at two seconds even when the previous commit has not drained", async () => {
	const { engine, clock, limit, upload, blobStorage, holdNextPreflight } = await createGcFixture();
	await limit(5);
	await upload("old", 5);
	clock.advanceTo(110);
	const preflight = holdNextPreflight();
	const commit = engine.entries.commit(author, { mutations: [{
		entryId: "old", mutationId: "m", op: "upsert", baseRevision: 0, blobId: "old", encryptedMetadata: "a",
	}] });
	await preflight.started;
	const attempt = upload("new", 5);
	await turn();
	const finished = vi.fn();
	const page = engine.entries.listStates(author, listPage).then(finished);
	clock.advanceTo(2_109);
	await turn();
	expect(finished).not.toHaveBeenCalled();
	clock.advanceTo(2_110);
	await expect(attempt).rejects.toMatchObject({ code: "quota_exceeded" });
	await page;
	expect(finished).toHaveBeenCalledTimes(1);
	preflight.release();
	await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
});

it("shares two seconds between draining a commit and waiting for deletion", async () => {
	const { clock, engine, limit, upload, usage, holdNextPreflight, holdNextDeletion } = await createGcFixture();
	await limit(5);
	await upload("expired", 4);
	await upload("current", 1);
	clock.advanceTo(110);
	const preflight = holdNextPreflight();
	const commit = engine.entries.commit(author, { mutations: [{
		entryId: "note", mutationId: "m", op: "upsert", baseRevision: 0, blobId: "current", encryptedMetadata: "a",
	}] });
	await preflight.started;
	const deletion = holdNextDeletion();
	const allocation = upload("new", 4);
	await turn();
	clock.advanceTo(1_610);
	preflight.release();
	await commit;
	await deletion.started;

	// The first 1,500 ms were spent draining, leaving 500 ms for the DELETE.
	const finished = vi.fn();
	const page = engine.entries.listStates(author, listPage).then(finished);
	clock.advanceTo(2_109);
	await turn();
	expect(finished).not.toHaveBeenCalled();
	clock.advanceTo(2_110);
	await expect(allocation).rejects.toMatchObject({ code: "quota_exceeded" });
	await page;
	expect(usage()).toBe(5);
	deletion.release();
	await engine.blobs.runGc();
	expect(usage()).toBe(1);
});

it("does not claim objects after the pressure budget expires during the policy check", async () => {
	const policy = Promise.withResolvers<boolean>();
	const checking = Promise.withResolvers<void>();
	const { engine, clock, limit, upload, blobStorage } = await createGcFixture({
		canApplyPolicy: () => { checking.resolve(); return policy.promise; },
	});
	await limit(5);
	await upload("old", 5);
	clock.advanceTo(110);
	const pending = upload("new", 5);
	await checking.promise;
	const page = engine.entries.listStates(author, listPage);
	clock.advanceTo(2_110);
	await expect(pending).rejects.toMatchObject({ code: "quota_exceeded" });
	await page;
	policy.resolve(true);
	await turn();
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();
});

it("rechecks access before a held request can read or mutate a paused vault", async () => {
	const { engine, clock, limit, upload, holdNextDeletion } = await createGcFixture();
	await limit(5);
	await upload("old", 5);
	clock.advanceTo(110);
	const deletion = holdNextDeletion();
	const allocation = upload("new", 5);
	await deletion.started;
	const held = [
		allocation,
		engine.blobs.canRead(author.vaultId, "old", "token"),
		engine.entries.listStates(author, listPage),
		engine.entries.commit(author, { mutations: [] }),
	].map(request => expect(request).rejects.toMatchObject({ code: "sync_paused" }));
	engine.vault.setSyncPause(author.vaultId, "maintenance");
	deletion.release();
	await Promise.all(held);
});

it("cancels queued requests on vault removal and waits for an in-flight delete", async () => {
	const { engine, clock, limit, upload, holdNextDeletion, objects } = await createGcFixture();
	await limit(5);
	await upload("old", 5);
	clock.advanceTo(110);
	const deletion = holdNextDeletion();
	const allocation = upload("new", 5);
	await deletion.started;
	const requests = Promise.allSettled([allocation, engine.entries.listStates(author, listPage), upload("held", 1)]);
	const purge = engine.vault.purge(author.vaultId);
	for (const result of await requests) {
		expect(result).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
	}
	expect(objects.has("vault-1/old")).toBe(true);
	deletion.release();
	await purge;
	expect(objects.size).toBe(0);
});

it("reopens admission after a failed pressure pass and keeps the failed object charged", async () => {
	const { engine, clock, upload, limit, usage, blobStorage } = await createGcFixture();
	await limit(5);
	await upload("old", 5);
	clock.advanceTo(111);
	const failed = Promise.withResolvers<{ failedKeys: string[] }>();
	blobStorage.deleteMany.mockImplementationOnce(() => failed.promise);
	const attempt = upload("new", 5);
	await turn();
	const page = engine.entries.listStates(author, listPage);
	failed.reject(new Error("disk unavailable"));
	await expect(attempt).rejects.toMatchObject({ code: "quota_exceeded" });
	await expect(page).resolves.toMatchObject({ entries: [] });
	expect(usage()).toBe(5);
});

it("coalesces pressure requests, bounds their wait and never spends a pending deletion", async () => {
	const { engine, clock, limit, usage, upload, blobStorage, holdNextDeletion } = await createGcFixture();
	await limit(10);
	await upload("old", 10);
	clock.advanceTo(111);
	const deletion = holdNextDeletion();
	const attempts = Promise.allSettled([upload("one", 10), upload("two", 10)]);
	await deletion.started;
	expect(usage()).toBe(10);
	clock.advanceTo(2_110);
	const read = engine.blobs.canRead(author.vaultId, "old", "token");
	const late = upload("late", 1);
	clock.advanceTo(2_111);
	expect(await read).toBe(false);
	await expect(late).rejects.toMatchObject({ code: "quota_exceeded" });
	await expect(upload("during-slow-delete", 1)).rejects.toMatchObject({ code: "quota_exceeded" });
	expect(await attempts).toMatchObject([
		{ status: "rejected", reason: { code: "quota_exceeded" } },
		{ status: "rejected", reason: { code: "quota_exceeded" } },
	]);
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
	deletion.release();
	await engine.blobs.runGc();
	expect(usage()).toBe(0);
});
