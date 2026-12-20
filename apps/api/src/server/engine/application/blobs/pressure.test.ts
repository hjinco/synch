import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { VaultActivity } from "../vault/activity";
import { createQuotaReclaimer } from "./pressure";
import { testBlobKey, testId } from "../../../../../test/helpers/uuid";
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
	const { engine, sqlite, clock, limit, usage, upload, objects } = await createGcFixture();
	await limit(10);
	await upload(testId("old"), 6);
	await upload(testId("pinned"), 2);
	sqlite.unitOfWork.run(({ blobs, entries, state }) => {
		blobs.updateState(testId("pinned"), "live", null);
		entries.upsertEntry({
			entryId: testId("note"), revision: 1, blobId: testId("pinned"), encryptedMetadata: "abc",
			deleted: false, updatedSeq: 1, updatedAt: clock.now(),
			updatedByUserId: author.userId, updatedByLocalVaultId: author.localVaultId, lastMutationId: testId("m"),
		});
		state.saveCommit(1, clock.now());
	});
	clock.advanceTo(111);
	await upload(testId("recent"), 2);
	await upload(testId("new"), 6);
	expect([...objects].sort()).toEqual([testBlobKey("new"), testBlobKey("pinned"), testBlobKey("recent")].sort());
	expect(usage()).toBe(10);
	await expect(upload(testId("overspend"), 1)).rejects.toMatchObject({ code: "quota_exceeded" });
});

it("rechecks quota pressure when a scheduled pass yields to the arriving upload", async () => {
	const policy = Promise.withResolvers<boolean>();
	const checking = Promise.withResolvers<void>();
	const { engine, clock, limit, upload, objects } = await createGcFixture({
		canApplyPolicy: async () => { checking.resolve(); return policy.promise; },
	});
	await limit(5);
	await upload(testId("old"), 5);
	clock.advanceTo(30_100);
	const maintenance = engine.maintenance.run();
	await checking.promise;
	const replacement = upload(testId("new"), 5);
	// Allow the reservation to join the running pass while its policy check is pending.
	await turn();
	policy.resolve(true);
	await Promise.all([maintenance, replacement]);
	expect([...objects]).toEqual([testBlobKey("new")]);
});

it("can reclaim more than one page for a reservation", async () => {
	const { clock, limit, upload, usage, blobStorage } = await createGcFixture();
	await limit(GC_BATCH_SIZE + 1);
	for (let i = 0; i <= GC_BATCH_SIZE; i++) await upload(testId("old-" + i), 1);
	clock.advanceTo(111);
	await upload(testId("large"), GC_BATCH_SIZE + 1);
	expect(blobStorage.deleteMany.mock.calls.map(([keys]) => keys.length)).toEqual([GC_BATCH_SIZE, 1]);
	expect(usage()).toBe(GC_BATCH_SIZE + 1);
});

it("stops after eight pressure passes and leaves the last page for idle cleanup", async () => {
	const { clock, limit, upload, engine, sqlite, blobStorage, usage } = await createGcFixture();
	const total = 8 * GC_BATCH_SIZE + 1;
	await limit(total);
	sqlite.unitOfWork.run(stores => {
		for (let i = 0; i < total; i++) {
			stores.blobs.persistStage(testId("old-" + i), { now: 100, deleteAfter: 110, sizeBytes: 1 });
		}
		stores.state.adjustStorageUsedBytes(total);
		stores.maintenance.enqueueEarlier("blob_gc", 110, 100);
	});
	clock.advanceTo(110);
	await expect(upload(testId("too-soon"), total)).rejects.toMatchObject({ code: "quota_exceeded" });
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(8);
	expect(usage()).toBe(1);
	clock.advanceTo(30_110);
	await engine.maintenance.run();
	expect(usage()).toBe(0);
});

it("spends only confirmed bytes after partial deletion and respects backoff for the rest", async () => {
	const { clock, limit, upload, usage, objects, blobStorage } = await createGcFixture();
	await limit(10);
	await upload(testId("confirmed"), 4);
	await upload(testId("failed"), 6);
	clock.advanceTo(110);
	blobStorage.deleteMany.mockImplementationOnce(async () => {
		objects.delete(testBlobKey("confirmed"));
		return { failedKeys: [testBlobKey("failed")] };
	});
	await upload(testId("fits"), 4);
	expect(usage()).toBe(10);
	await expect(upload(testId("excess"), 1)).rejects.toMatchObject({ code: "quota_exceeded" });
	expect([...objects].sort()).toEqual([testBlobKey("failed"), testBlobKey("fits")].sort());
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
});

it("admits only one of two competing reservations for the same reclaimed bytes", async () => {
	const { clock, limit, upload, usage, objects, blobStorage } = await createGcFixture();
	await limit(5);
	await upload(testId("expired"), 5);
	clock.advanceTo(110);
	const attempts = await Promise.allSettled([upload(testId("one"), 5), upload(testId("two"), 5)]);
	expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
	expect(attempts.find(a => a.status === "rejected")).toMatchObject({ reason: { code: "quota_exceeded" } });
	expect(usage()).toBe(5);
	expect(objects.size).toBe(1);
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
});

it("drains an admitted commit, then holds new sync work in only the pressured vault", async () => {
	const { engine, sqlite, clock, upload, limit, usage, blobStorage, holdNextDeletion, holdNextPreflight } = await createGcFixture();
	const other = await createGcFixture();
	await limit(10);
	await upload(testId("expired"), 6);
	await upload(testId("committing"), 4);
	sqlite.unitOfWork.run(({ blobs, entries, state }) => {
		blobs.updateState(testId("committing"), "live", null);
		entries.upsertEntry({
			entryId: testId("a"), revision: 1, blobId: testId("committing"), encryptedMetadata: "seed",
			deleted: false, updatedSeq: 1, updatedAt: clock.now(),
			updatedByUserId: author.userId, updatedByLocalVaultId: author.localVaultId, lastMutationId: testId("seed"),
		});
		state.saveCommit(1, clock.now());
	});
	clock.advanceTo(111);
	const preflight = holdNextPreflight();
	const mutation = {
		entryId: testId("a"), mutationId: testId("a"), op: "upsert" as const, baseRevision: 1,
		contentRef: { rootKind: "whole" as const, rootId: testId("committing") }, encryptedMetadata: envelope("a"),
	};
	const commit = engine.entries.commitV3(author, { mutations: [mutation] });
	await preflight.started;
	const deletion = holdNextDeletion();
	const allocation = upload(testId("new"), 5);
	await turn();
	expect(blobStorage.deleteMany).not.toHaveBeenCalled();

	const finished = vi.fn();
	const pending = Promise.all([
		engine.entries.listStates(author, listPage).then(finished),
		engine.entries.listDeleted(author, { before: null, limit: 10 }).then(finished),
		engine.entries.listVersions(author, { entryId: testId("a"), before: null, limit: 10 }).then(finished),
		engine.entries.commitV3(author, { mutations: [{
			entryId: testId("b"), mutationId: testId("b"), op: "delete", baseRevision: 0,
			contentRef: null, encryptedMetadata: envelope("b"),
		}] }).then(finished),
		engine.entries.purge(author, { entries: [] }).then(finished),
		engine.blobs.canRead(author.vaultId, testId("committing"), "token").then(finished),
		upload(testId("small"), 1).then(finished),
	]);
	await other.upload(testId("unrelated"), 1);
	await turn();
	expect(finished).not.toHaveBeenCalled();
	preflight.release();
	await expect(commit).resolves.toMatchObject({ results: [{ status: "accepted" }] });
	await deletion.started;
	expect(blobStorage.deleteMany).toHaveBeenCalledExactlyOnceWith([testBlobKey("expired")]);
	expect(finished).not.toHaveBeenCalled();
	deletion.release();
	await Promise.all([allocation, pending]);
	expect(finished).toHaveBeenCalledTimes(7);
	expect(usage()).toBe(10);
});

it("releases the gate at two seconds even when the previous commit has not drained", async () => {
	const { engine, sqlite, clock, limit, upload, blobStorage, holdNextPreflight } = await createGcFixture();
	await limit(6);
	await upload(testId("old"), 5);
	await upload(testId("live-entry"), 1);
	sqlite.unitOfWork.run(({ blobs, entries, state }) => {
		blobs.updateState(testId("live-entry"), "live", null);
		entries.upsertEntry({
			entryId: testId("old"), revision: 1, blobId: testId("live-entry"), encryptedMetadata: envelope("seed"),
			deleted: false, updatedSeq: 1, updatedAt: clock.now(),
			updatedByUserId: author.userId, updatedByLocalVaultId: author.localVaultId, lastMutationId: testId("seed"),
		});
		state.saveCommit(1, clock.now());
	});
	clock.advanceTo(110);
	const preflight = holdNextPreflight();
	const commit = engine.entries.commitV3(author, { mutations: [{
		entryId: testId("old"), mutationId: testId("m"), op: "delete", baseRevision: 1, contentRef: null, encryptedMetadata: envelope("a"),
	}] });
	await preflight.started;
	const attempt = upload(testId("new"), 5);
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
	const { clock, engine, sqlite, limit, upload, usage, holdNextPreflight, holdNextDeletion } = await createGcFixture();
	await limit(5);
	await upload(testId("expired"), 4);
	await upload(testId("current"), 1);
	sqlite.unitOfWork.run(({ blobs, entries, state }) => {
		blobs.updateState(testId("current"), "live", null);
		entries.upsertEntry({
			entryId: testId("note"), revision: 1, blobId: testId("current"), encryptedMetadata: "seed",
			deleted: false, updatedSeq: 1, updatedAt: clock.now(),
			updatedByUserId: author.userId, updatedByLocalVaultId: author.localVaultId, lastMutationId: testId("seed"),
		});
		state.saveCommit(1, clock.now());
	});
	clock.advanceTo(110);
	const preflight = holdNextPreflight();
	const commit = engine.entries.commitV3(author, { mutations: [{
		entryId: testId("note"), mutationId: testId("m"), op: "upsert", baseRevision: 1,
		contentRef: { rootKind: "whole", rootId: testId("current") }, encryptedMetadata: envelope("a"),
	}] });
	await preflight.started;
	const deletion = holdNextDeletion();
	const allocation = upload(testId("new"), 4);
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
	await upload(testId("old"), 5);
	clock.advanceTo(110);
	const pending = upload(testId("new"), 5);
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
	await upload(testId("old"), 5);
	clock.advanceTo(110);
	const deletion = holdNextDeletion();
	const allocation = upload(testId("new"), 5);
	await deletion.started;
	const held = [
		allocation,
		engine.blobs.canRead(author.vaultId, testId("old"), "token"),
		engine.entries.listStates(author, listPage),
		engine.entries.commitV3(author, { mutations: [{
			entryId: testId("entry"), mutationId: testId("mutation"), op: "delete",
			baseRevision: 1, contentRef: null, encryptedMetadata: envelope("deleted"),
		}] }),
	].map(request => expect(request).rejects.toMatchObject({ code: "sync_paused" }));
	engine.vault.setSyncPause(author.vaultId, "maintenance");
	deletion.release();
	await Promise.all(held);
});

it("cancels queued requests on vault removal and waits for an in-flight delete", async () => {
	const { engine, clock, limit, upload, holdNextDeletion, objects } = await createGcFixture();
	await limit(5);
	await upload(testId("old"), 5);
	clock.advanceTo(110);
	const deletion = holdNextDeletion();
	const allocation = upload(testId("new"), 5);
	await deletion.started;
	const requests = Promise.allSettled([allocation, engine.entries.listStates(author, listPage), upload(testId("held"), 1)]);
	const purge = engine.vault.purge(author.vaultId);
	for (const result of await requests) {
		expect(result).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
	}
	expect(objects.has(testBlobKey("old"))).toBe(true);
	deletion.release();
	await purge;
	expect(objects.size).toBe(0);
});

it("reopens admission after a failed pressure pass and keeps the failed object charged", async () => {
	const { engine, clock, upload, limit, usage, blobStorage } = await createGcFixture();
	await limit(5);
	await upload(testId("old"), 5);
	clock.advanceTo(111);
	const failed = Promise.withResolvers<{ failedKeys: string[] }>();
	blobStorage.deleteMany.mockImplementationOnce(() => failed.promise);
	const attempt = upload(testId("new"), 5);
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
	await upload(testId("old"), 10);
	clock.advanceTo(111);
	const deletion = holdNextDeletion();
	const attempts = Promise.allSettled([upload(testId("one"), 10), upload(testId("two"), 10)]);
	await deletion.started;
	expect(usage()).toBe(10);
	clock.advanceTo(2_110);
	const read = engine.blobs.canRead(author.vaultId, testId("old"), "token");
	const late = upload(testId("late"), 1);
	clock.advanceTo(2_111);
	expect(await read).toBe(false);
	await expect(late).rejects.toMatchObject({ code: "quota_exceeded" });
	await expect(upload(testId("during-slow-delete"), 1)).rejects.toMatchObject({ code: "quota_exceeded" });
	expect(await attempts).toMatchObject([
		{ status: "rejected", reason: { code: "quota_exceeded" } },
		{ status: "rejected", reason: { code: "quota_exceeded" } },
	]);
	expect(blobStorage.deleteMany).toHaveBeenCalledTimes(1);
	deletion.release();
	await engine.blobs.runGc();
	expect(usage()).toBe(0);
});

it("does not let an impossible metadata request suppress a viable multi-pass payload reclamation", async () => {
	const runtime = createTestRuntime();
	const activity = new VaultActivity(runtime.now);
	let used = 1000;
	const collect = vi.fn(async () => {
		used -= 100;
		return "completed" as const;
	});
	const request = createQuotaReclaimer({
		activity, runtime, collect, hasWork: () => used > 0,
		state: {
			readStorageUsedBytes: () => used,
			readVaultLimits: () => ({ storageLimitBytes: 1000, versionHistoryRetentionDays: 1 }),
		},
	});
	const invalid = () => request(1001, { maximumUsedBytes: 900, usedBytes: () => used });
	expect(invalid()).toBeUndefined();
	const pending = request(250);
	expect(invalid()).toBeUndefined();
	await pending;
	expect(collect).toHaveBeenCalledTimes(3);
	expect(activity.isPaused).toBe(false);
});
