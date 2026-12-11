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
		return { engine, objects, blobStorage, used, collect };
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
