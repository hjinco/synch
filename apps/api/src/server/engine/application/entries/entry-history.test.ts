import { createTestRuntime } from "../../../../../test/helpers/engine-runtime";
import { afterEach, expect, it } from "vitest";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import type { RestoreInput } from "../../domain/replication/types";

afterEach(closeAllTestSqliteCoordinators);

async function historyFixture(runtime = createTestRuntime()) {
	const { engine, upload } = await createTestEngine({ runtime });
	const { entries } = engine;
	const entryId = "entry";
	const list = () => entries.listStates({ sinceCursor: 0, targetCursor: null, after: null, limit: 10 });
	const history = () => entries.listVersions({ entryId, before: null, limit: 10 }).versions;
	await upload("blob", 10);
	for (const [baseRevision, encryptedMetadata] of ["created", "sampled", "current"].entries()) {
		await entries.commit(author, { mutations: [{
			entryId, baseRevision, encryptedMetadata, mutationId: encryptedMetadata, op: "upsert", blobId: "blob",
		}] });
	}
	const target = history().find((version) => version.sourceRevision === 2);
	if (!target) throw new Error("missing sampled version");
	const restore: RestoreInput = {
		entryId, baseRevision: 3, versionId: target.versionId, op: "upsert", blobId: "blob",
		encryptedMetadata: "client-reencrypted",
	};
	return { engine, entries, list, history, restore };
}

it("restores eligible items, keeps the previous ciphertext in history and reports rejected siblings", async () => {
	const { entries, list, history, restore } = await historyFixture();
	const result = await entries.restore(author, { restores: [
		{ ...restore, baseRevision: 1 },
		{ ...restore, op: "delete", blobId: null },
		restore,
		// Both requests were prepared at revision 3. Only the first can apply.
		restore,
	] });
	expect(result).toMatchObject({
		cursor: 4, broadcastCursor: 4,
		results: [
			{ status: "rejected", code: "stale_revision", expectedBaseRevision: 3, receivedBaseRevision: 1 },
			{ status: "rejected", code: "version_mismatch" },
			{ status: "accepted", restoredFromVersionId: restore.versionId, restoredFromRevision: 2, cursor: 4, revision: 4 },
			{ status: "rejected", code: "stale_revision", expectedBaseRevision: 4, receivedBaseRevision: 3 },
		],
	});
	expect(list().entries).toMatchObject([{ revision: 4, blobId: "blob", encryptedMetadata: "client-reencrypted" }]);
	expect(history().filter((version) => version.reason === "before_restore")).toMatchObject([
		{ sourceRevision: 3, encryptedMetadata: "current" },
	]);
});

it("keeps deleted history when a paused vault rejects purge", async () => {
	const { engine, entries, history, restore } = await historyFixture();
	await entries.commit(author, { mutations: [{
		entryId: restore.entryId, baseRevision: 3, mutationId: "delete", op: "delete", blobId: null, encryptedMetadata: "deleted",
	}] });
	const before = history();
	engine.vault.setSyncPause(author.vaultId, "stop");
	await expect(entries.purge(author.vaultId, { entries: [{ entryId: restore.entryId, revision: 4 }] }))
		.rejects.toMatchObject({ code: "sync_paused" });
	expect(history()).toEqual(before);
});

it("stops listing and restoring a version exactly at its persisted expiry", async () => {
	const runtime = createTestRuntime(100);
	const { entries, history, restore, list } = await historyFixture(runtime);
	runtime.advanceTo(100 + 86_400_000 - 1);
	expect(history().map(version => version.versionId)).toContain(restore.versionId);
	runtime.advanceTo(100 + 86_400_000);
	expect(history()).toEqual([]);
	await expect(entries.restore(author, { restores: [restore] })).resolves.toMatchObject({
		cursor: 3, broadcastCursor: null, results: [{ status: "rejected", code: "not_found" }],
	});
	expect(list().entries[0]?.revision).toBe(3);
});
