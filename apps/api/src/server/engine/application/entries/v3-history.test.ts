import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { afterEach, expect, it } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createGcFixture } from "../../../../../test/helpers/vault-engine";
import { confirmUpload, uploadPlan } from "../../../../../test/helpers/upload-sessions";
import { commitMutation, sealUpload } from "../../../../../test/helpers/v3-commit";
import { testId } from "../../../../../test/helpers/uuid";
import { block } from "../../../../../test/helpers/v3-objects";
import { entryVersions, mutationReceipts } from "../../../db/do";
import { V3_DELETE_GRACE_MS } from "../../domain/blobs/gc-policy";
import type { ContentRef, V3Mutation } from "../../domain/replication/v3-mutation";

afterEach(closeAllTestSqliteCoordinators);

const entryId = testId("entry");
const whole: ContentRef = { rootKind: "whole", rootId: testId("legacy") };
const day = 86_400_000;

function metadata(label: string, baseRevision: number, contentRef: ContentRef | null, versionId?: string): V3Mutation {
	return {
		entryId, baseRevision, contentRef, versionId, mutationId: testId(label),
		op: contentRef ? "upsert" : "delete", encryptedMetadata: envelope("sealed-" + label),
	};
}

async function fixture() {
	const f = await createGcFixture();
	const { entries, uploads } = f.engine;
	const { db } = f.sqlite.handle;
	const stores = f.sqlite.unitOfWork.stores;
	const commit = (...mutations: V3Mutation[]) => entries.commitV3(author, { mutations });
	const history = () => db.select().from(entryVersions).all();
	const receipts = () => db.select().from(mutationReceipts).all();
	const head = () => stores.entries.readEntry(entryId);
	const seal = (label: string, baseRevision: number, paged = false) =>
		sealUpload(uploads, author, { ...uploadPlan(label, paged ? "page" : null, paged ? 1 : 0), baseRevision });

	async function createLegacy() {
		await f.upload(whole.rootId, 50);
		f.sqlite.unitOfWork.run(({ blobs, entries: entryStore, state }) => {
			const cursor = state.currentCursor() + 1;
			blobs.updateState(whole.rootId, "live", null);
			entryStore.upsertEntry({
				entryId, revision: 1, blobId: whole.rootId, encryptedMetadata: "old-v2",
				deleted: false, updatedSeq: cursor, updatedAt: f.clock.now(),
				updatedByUserId: author.userId, updatedByLocalVaultId: author.localVaultId,
				lastMutationId: testId("original"),
			});
			state.saveCommit(cursor, f.clock.now());
		});
	}
	return { ...f, stores, history, receipts, head, commit, seal, uploads, createLegacy };
}

it("skips writes to a live whole blob across v3 edits but clears a stale deadline", async () => {
	const f = await fixture();
	await f.createLegacy();
	const { sqlite } = f.sqlite;
	sqlite.exec(`CREATE TRIGGER reject_redundant_promotion BEFORE UPDATE ON blobs
		WHEN OLD.state = 'live' AND OLD.delete_after IS NULL
		BEGIN SELECT RAISE(ABORT, 'redundant blob update'); END`);
	expect((await f.commit(metadata("edit-v3", 1, whole))).results).toMatchObject([{ revision: 2 }]);
	sqlite.exec("DROP TRIGGER reject_redundant_promotion");
	f.stores.blobs.updateState(whole.rootId, "live", 123);
	expect((await f.commit(metadata("repair", 2, whole))).results).toMatchObject([{ revision: 3 }]);
	expect(f.stores.blobs.readBlob(whole.rootId)).toMatchObject({ state: "live", deleteAfter: null });
});

it("protects each whole conversion even after a rename, restore and second conversion in the same bucket", async () => {
	const f = await fixture();
	await f.createLegacy();
	const rename = metadata("rename", 1, whole);
	expect((await f.commit(rename)).results).toMatchObject([{ revision: 2 }]);
	expect(f.history()).toMatchObject([{ sourceRevision: 2, reason: "auto", bucketStartMs: 0 }]);
	const first = await f.seal("first", 2);
	await f.commit(first);
	await f.commit(first);
	let versions = f.history().filter(v => v.reason === "before_v3");
	expect(versions).toMatchObject([{
		sourceRevision: 2, encryptedMetadata: rename.encryptedMetadata, bucketStartMs: null,
		blobId: whole.rootId, expiresAt: f.clock.now() + day,
	}]);
	expect(f.usage()).toBe(50 + 64);
	const legacy = () => f.stores.blobs.readBlob(whole.rootId);
	expect(legacy()).toMatchObject({ state: "pending_delete", deleteAfter: f.clock.now() });
	const restore = metadata("restore", 3, whole, versions[0].versionId);
	expect((await f.commit(restore)).results).toMatchObject([{ revision: 4, restoredFromRevision: 2 }]);
	expect(legacy()).toMatchObject({ state: "live", deleteAfter: null });
	expect(f.history().filter(v => v.reason === "before_restore")).toMatchObject([{
		blobId: first.contentRef!.rootId, sourceRevision: 3, encryptedMetadata: first.encryptedMetadata,
	}]);
	const again = await f.seal("again", 4, true);
	await f.commit(again);
	versions = f.history().filter(v => v.reason === "before_v3");
	expect(versions.map(v => v.sourceRevision)).toEqual([2, 4]);
	expect(versions[1]).toMatchObject({ blobId: whole.rootId, encryptedMetadata: restore.encryptedMetadata });
	expect(f.history()).toHaveLength(4);
	await f.engine.blobs.runGc();
	expect(f.usage()).toBe(50 + 4 * 64);
	expect(f.blobStorage.putCiphertext).toHaveBeenCalledTimes(4);
	expect(f.head()).toMatchObject({ revision: 5, blobId: again.contentRef!.rootId });
});

it("replays restores past history expiry and never accepts a different version under the same mutation ID", async () => {
	const f = await fixture();
	await f.createLegacy();
	await f.commit(await f.seal("converted", 1));
	const [version] = f.history();
	f.clock.advanceTo(1_000);
	const restore = metadata("restore", 2, whole, version.versionId);
	const response = await f.commit(restore);
	expect(response.results).toMatchObject([{
		revision: 3, restoredFromVersionId: version.versionId, restoredFromRevision: 1, cursor: 3,
	}]);
	const rename = metadata("rename", 3, whole);
	await f.commit(rename);
	f.clock.advanceTo(version.expiresAt);
	const fresh = metadata("another", 4, whole, version.versionId);
	expect((await f.commit(fresh)).results).toMatchObject([{ code: "not_found" }]);
	await f.engine.blobs.runGc();
	expect(f.stores.versions.readRestoreSource(entryId, version.versionId)).toBeNull();
	expect(await f.commit(restore)).toEqual({ ...response, broadcastCursor: null });
	expect((await f.commit({ ...restore, versionId: testId("other") })).results).toMatchObject([{ code: "mutation_conflict" }]);
	expect(f.receipts().find(r => r.mutationId === restore.mutationId)).toMatchObject({
		uploadRequestHash: null, restoreSourceRevision: 1, expiresAt: 1_000 + day,
	});
	await expect(f.uploads.begin(author, { ...uploadPlan("fake"), mutationId: rename.mutationId }))
		.rejects.toThrow("upload_conflict");
	expect(f.head()).toMatchObject({ revision: 4, encryptedMetadata: rename.encryptedMetadata });
});

it("restores a deletion as a tombstone and keeps one snapshot of the previous live file", async () => {
	const f = await fixture();
	const file = await f.seal("create", 0);
	await f.commit(file, metadata("delete", 1, null));
	expect(f.head()).toMatchObject({ revision: 2, deleted: true, blobId: null });
	const [snapshot] = f.history();
	expect(snapshot).toMatchObject({ reason: "before_delete", opType: "upsert", sourceRevision: 1 });
	const restore = metadata("restore", 2, file.contentRef, snapshot.versionId);
	await f.commit(restore);
	const tombstone = f.history().find(v => v.opType === "delete")!;
	expect(tombstone).toMatchObject({ reason: "before_restore", sourceRevision: 2, blobId: null });
	const remove = metadata("restore-deletion", 3, null, tombstone.versionId);
	await f.commit(remove);
	expect(f.head()).toMatchObject({ deleted: true, blobId: null, revision: 4 });
	expect(f.history().map(v => v.reason)).toEqual(["before_delete", "before_restore", "before_delete"]);
	await f.engine.entries.purge(author, { entries: [{ entryId, revision: 4 }] });
	expect(f.history()).toEqual([]);
	expect((await f.commit(remove)).results).toMatchObject([{ restoredFromRevision: 2, cursor: 4 }]);
	expect(f.stores.blobs.readBlob(file.contentRef!.rootId)?.state).toBe("pending_delete");
	f.clock.advanceTo(f.clock.now() + V3_DELETE_GRACE_MS);
	await f.engine.blobs.runGc();
	expect(f.usage()).toBe(0);
	expect(f.receipts()).toHaveLength(4);
});

it("requires the current reference for rename and the exact retained entry, operation and kind for restore", async () => {
	const f = await fixture();
	await f.createLegacy();
	const next = await f.seal("next", 1);
	await f.commit(next);
	const version = f.history()[0].versionId;
	const otherId = testId("other-entry");
	await f.commit(await sealUpload(f.uploads, author, { ...uploadPlan("other"), entryId: otherId }));
	const restore = metadata("restore", 2, whole, version);
	const results = await f.commit(
		metadata("unpublished", 2, whole),
		metadata("wrong-kind", 2, { rootKind: "manifest", rootId: next.contentRef!.rootId }),
		{ ...restore, contentRef: next.contentRef },
		{ ...restore, contentRef: { ...whole, rootKind: "block" } },
		{ ...restore, op: "delete", contentRef: null },
		{ ...restore, entryId: otherId, baseRevision: 1 },
	);
	expect(results.results.map(r => r.status === "rejected" && r.code)).toEqual([
		"invalid_reference", "invalid_reference", "version_mismatch", "invalid_reference", "version_mismatch", "not_found",
	]);
	expect(results.broadcastCursor).toBeNull();
	expect(f.history()).toHaveLength(1);
	expect(f.head()?.revision).toBe(2);
});

it.each(["staged", "deleting"] as const)("does not restore a %s whole root even with a matching version", async state => {
	const f = await fixture();
	await f.createLegacy();
	await f.commit(await f.seal("edit", 1));
	f.stores.blobs.updateState(whole.rootId, state, f.clock.now());
	const request = metadata("restore", 2, whole, f.history()[0].versionId);
	expect((await f.commit(request)).results).toMatchObject([{ code: "invalid_reference" }]);
	expect(f.head()?.revision).toBe(2);
});

it.each(["staged", "deleting", "unknown"] as const)("never converts a %s current whole into readable history", async state => {
	const f = await fixture();
	await f.createLegacy();
	const edit = await f.seal("replace", 1);
	f.sqlite.handle.exec("UPDATE blobs SET state = ? WHERE kind = 'whole'", state);
	const result = await f.commit(edit, metadata("delete", 1, null), metadata("rename", 1, whole));
	expect(result.results).toMatchObject(Array(3).fill({ code: "invalid_reference" }));
	expect(f.stores.blobs.readBlob(whole.rootId)?.state).toBe(state);
	expect(f.stores.uploads.read(edit.transferId!)?.phase).toBe("sealed");
	expect(f.head()?.revision).toBe(1);
	expect(f.history()).toEqual([]);
	expect(f.receipts()).toEqual([]);
});

it("checks the outgoing root on restore and still permits a pending whole protected by history", async () => {
	const f = await fixture();
	await f.createLegacy();
	const edit = await f.seal("edit", 1);
	await f.commit(edit);
	const restore = metadata("restore", 2, whole, f.history()[0].versionId);
	f.sqlite.handle.exec("UPDATE blobs SET state = 'deleting', delete_after = 100 WHERE kind = 'block'");
	expect((await f.commit(restore)).results).toMatchObject([{ code: "invalid_reference" }]);
	expect(f.history()).toHaveLength(1);
	f.sqlite.handle.exec("UPDATE blobs SET state = 'live', delete_after = NULL WHERE kind = 'block'");
	expect((await f.commit(restore)).results).toMatchObject([{ status: "accepted" }]);
	expect(f.stores.blobs.readBlob(whole.rootId)).toMatchObject({ state: "live", deleteAfter: null });
});

it("preserves generations and charges across block → manifest → block, then retires only unreachable objects", async () => {
	const f = await fixture();
	const first = await f.seal("first", 0);
	const a = first.contentRef!.rootId;
	await f.commit(first);
	const root = { ...uploadPlan("expanded", "block", 2), baseRevision: 1 };
	const b = block(testId("tail"));
	const batch = [block(a, "reuse"), b].sort((l, r) => l.blobId < r.blobId ? -1 : 1);
	await f.uploads.begin(author, root);
	await f.uploads.declare(author, { transferId: root.transferId, parentId: root.root.blobId, batch: 0, children: batch });
	await confirmUpload(f.uploads, author, root, b);
	await confirmUpload(f.uploads, author, root);
	const manifest = commitMutation(root);
	expect((await f.commit(manifest)).results).toMatchObject([{ code: "upload_not_sealed" }]);
	await f.uploads.seal(author, root.transferId);
	await f.commit(manifest);
	const generation = f.stores.objects.read(b.blobId)!.storageGeneration;
	const last = { ...uploadPlan("shrunk"), root: b, reuseRoot: true, checksum: undefined, baseRevision: 2 };
	await f.uploads.begin(author, last);
	await f.commit(commitMutation(last));
	await f.engine.blobs.runGc();
	expect(f.usage()).toBe(3 * 64);
	expect(f.blobStorage.putCiphertext).toHaveBeenCalledTimes(3);
	expect(f.history()).toMatchObject([{ reason: "auto", sourceRevision: 2, blobId: root.root.blobId }]);
	f.clock.advanceTo(100 + day);
	await f.engine.blobs.runGc();
	for (let i = 0; i < 2; i++) {
		f.clock.advanceTo(f.clock.now() + V3_DELETE_GRACE_MS);
		await f.engine.blobs.runGc();
	}
	expect(f.stores.objects.read(a)).toBeNull();
	expect(f.stores.objects.read(b.blobId)).toMatchObject({ state: "live", storageGeneration: generation });
	expect(f.usage()).toBe(64);
});

it.each([
	["history", "BEFORE INSERT ON entry_versions WHEN NEW.reason = 'before_v3'", "IGNORE"],
	["receipt", "BEFORE INSERT ON mutation_receipts WHEN NEW.revision = 2", "ABORT, 'failed'"],
	["transfer", "BEFORE UPDATE OF phase ON transfers WHEN NEW.base_revision = 1", "IGNORE"],
	["release", "BEFORE UPDATE OF state ON blobs WHEN NEW.kind = 'whole'", "IGNORE"],
	["entry", "BEFORE UPDATE OF revision ON entries", "IGNORE"],
	["cursor", "BEFORE UPDATE OF current_cursor ON coordinator_state", "IGNORE"],
])("rolls back both siblings and releases no pins on %s failure", async (_, trigger, action) => {
	const f = await fixture();
	await f.createLegacy();
	const other = await sealUpload(f.uploads, author, { ...uploadPlan("other"), entryId: testId("other") });
	const edit = await f.seal("edit", 1);
	const { handle, sqlite } = f.sqlite;
	handle.exec(`CREATE TRIGGER fail_publish ${trigger} BEGIN SELECT RAISE(${action}); END`);
	const state = () => ["entries", "entry_versions", "blobs", "transfers", "mutation_receipts", "coordinator_state", "maintenance_jobs"]
		.map(table => sqlite.prepare(`SELECT * FROM ${table}`).all());
	const original = state();
	await expect(f.commit(other, edit)).rejects.toThrow();
	expect(state()).toEqual(original);
	handle.exec("DROP TRIGGER fail_publish");
	expect((await f.commit(other, edit)).results).toMatchObject([{ revision: 1, cursor: 2 }, { revision: 2, cursor: 3 }]);
	expect(f.history()).toMatchObject([{ reason: "before_v3", encryptedMetadata: "old-v2", sourceRevision: 1 }]);
});

it("keeps the original revision and no restore receipt if promoting the whole was skipped", async () => {
	const f = await fixture();
	await f.createLegacy();
	await f.commit(await f.seal("conversion", 1));
	const restore = metadata("restore", 2, whole, f.history()[0].versionId);
	f.sqlite.handle.exec(`CREATE TRIGGER skip_promote BEFORE UPDATE OF state ON blobs
		WHEN NEW.kind = 'whole' AND NEW.state = 'live' BEGIN SELECT RAISE(IGNORE); END`);
	await expect(f.commit(restore)).rejects.toThrow("Could not persist whole blob state");
	expect(f.head()?.revision).toBe(2);
	expect(f.history()).toHaveLength(1);
	expect(f.receipts()).toHaveLength(1);
	expect(f.stores.blobs.readBlob(whole.rootId)?.state).toBe("pending_delete");
	f.sqlite.handle.exec("DROP TRIGGER skip_promote");
	expect((await f.commit(restore)).results).toMatchObject([{ revision: 3, cursor: 3 }]);
	expect(f.stores.blobs.readBlob(whole.rootId)).toMatchObject({ state: "live", deleteAfter: null });
});

it("captures the last pending edit before deletion and never flushes it over the tombstone", async () => {
	const f = await fixture();
	await f.createLegacy();
	const first = metadata("first", 1, whole);
	const last = metadata("last", 2, whole);
	const remove = metadata("remove", 3, null);
	const result = await f.commit(first, last, remove);
	expect(result.results).toMatchObject([{ revision: 2 }, { revision: 3 }, { revision: 4 }]);
	expect(f.head()).toMatchObject({ deleted: true, blobId: null, revision: 4 });
	expect(f.history()).toMatchObject([
		{ reason: "auto", sourceRevision: 2, encryptedMetadata: first.encryptedMetadata },
		{ reason: "before_delete", sourceRevision: 3, encryptedMetadata: last.encryptedMetadata },
	]);
	expect(await f.commit(remove, last, first)).toEqual({
		cursor: 4, broadcastCursor: null, results: result.results.toReversed(),
	});
});

it.each([
	["UPDATE OF revision ON entries", "NEW.revision = 12", "entry revision"],
	["INSERT ON mutation_receipts", "NEW.revision = 12", "mutation receipt"],
])("rolls back history, pending edits and earlier receipt batches on ignored %s", async (event, condition, message) => {
	const f = await fixture();
	await f.createLegacy();
	const before = f.head();
	const edits = Array.from({ length: 11 }, (_, i) => metadata("edit-" + i, i + 1, whole));
	f.sqlite.handle.exec(`CREATE TRIGGER ignore_write BEFORE ${event} WHEN ${condition} BEGIN SELECT RAISE(IGNORE); END`);
	await expect(f.commit(...edits)).rejects.toThrow(message);
	expect(f.head()).toEqual(before);
	expect(f.history()).toEqual([]);
	expect(f.receipts()).toEqual([]);
	expect(f.stores.state.currentCursor()).toBe(1);
	f.sqlite.handle.exec("DROP TRIGGER ignore_write");
	expect((await f.commit(...edits)).broadcastCursor).toBe(12);
	expect(f.receipts()).toHaveLength(11);
});

it.each([[1000, "short", 1000], [2000, "short", 2000], [2000, "x".repeat(2200), 500]] as const)(
	"paginates unfiltered continuations without skipping encrypted entries (case %#)",
	async (limit, encryptedMetadata, expected) => {
		const f = await fixture();
		const blobId = testId("shared");
		await f.upload(blobId, 10);
		const ids = Array.from({ length: limit + 102 }, (_, i) => testId(`entry-${i}`));
		f.sqlite.unitOfWork.run(({ blobs, entries: entryStore, state }) => {
			blobs.updateState(blobId, "live", null);
			let cursor = state.currentCursor();
			for (const id of ids) {
				cursor += 1;
				entryStore.upsertEntry({
					entryId: id, revision: 1, blobId, encryptedMetadata,
					deleted: false, updatedSeq: cursor, updatedAt: f.clock.now(),
					updatedByUserId: author.userId, updatedByLocalVaultId: author.localVaultId,
					lastMutationId: testId(`create-${id}`),
				});
			}
			state.saveCommit(cursor, f.clock.now());
		});
		const first = await f.engine.entries.listStates(author, { sinceCursor: 0, after: null, limit: 100, targetCursor: null });
		const received = [...first.entries];
		let after = first.nextAfter;
		while (after) {
			const page = await f.engine.entries.listStates(author, {
				sinceCursor: 0, after, limit, targetCursor: first.targetCursor,
			});
			expect(page.entries).toHaveLength(Math.min(expected, ids.length - received.length));
			received.push(...page.entries);
			after = page.nextAfter;
		}
		expect(received.map(row => row.entryId)).toEqual(ids);
	},
);
