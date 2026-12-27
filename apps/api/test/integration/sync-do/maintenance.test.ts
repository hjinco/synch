import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it, vi } from "bun:test";
import { env } from "cloudflare:workers";
import { expectStatus } from "../../helpers/cloudflare/api";
import { testId } from "../../helpers/uuid";
import { createStagedSyncSession } from "./helpers";

describe("sync durable object maintenance integration", () => {
	it("drains due maintenance jobs from the durable object alarm", async () => {
		const { primary, stub, blobId } = await createStagedSyncSession(testId("alarm"), "alarm-body");
		await runInDurableObject(stub, async (instance, state) => {
			const { sql } = state.storage;
			const jobs = () => sql.exec("SELECT key FROM maintenance_jobs ORDER BY key").toArray();
			expect(jobs()).toEqual([{ key: "blob_gc" }]);
			expect(await state.storage.getAlarm()).toEqual(expect.any(Number));

			const expiredAt = Date.now() - 1;
			sql.exec("UPDATE blobs SET delete_after = ? WHERE blob_id = unhex(?, '-')", expiredAt, blobId);
			sql.exec("UPDATE maintenance_jobs SET due_at = ? WHERE key = 'blob_gc'", expiredAt);
			await instance.alarm();
			const deferred = sql.exec<{ due_at: number }>(
				"SELECT due_at FROM maintenance_jobs WHERE key = 'blob_gc'",
			).one().due_at;
			expect(deferred).toBeGreaterThan(Date.now());
			const clock = vi.spyOn(Date, "now").mockReturnValue(deferred + 1);
			try {
				await instance.alarm();
			} finally {
				clock.mockRestore();
			}
			expect(sql.exec("SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')", blobId).toArray()).toEqual([]);
			expect(jobs()).toEqual([]);
		});

		const row = await env.DB.prepare("SELECT vault_id, staged_blob_count FROM vault_sync_status WHERE vault_id = ?")
			.bind(primary.vaultId).first();
		expect(row).toEqual({ vault_id: primary.vaultId, staged_blob_count: 0 });
	});

	it("retries a quota-limited PUT after reclaiming eligible bytes", async () => {
		const { primary, stub, blobs, blobId } = await createStagedSyncSession(testId("pressure"), "old");
		await runInDurableObject(stub, async (_instance, state) => {
			state.storage.sql.exec("UPDATE coordinator_state SET storage_limit_bytes = 3 WHERE id = 1");
			state.storage.sql.exec("UPDATE blobs SET delete_after = 1 WHERE blob_id = unhex(?, '-')", blobId);
		});

		const replacement = testId("replacement");
		await expectStatus(blobs.put(replacement, "new"), 201);
		expect(await env.SYNC_BLOBS.head(`${primary.vaultId}/${blobId}`)).toBeNull();
		const stored = await env.SYNC_BLOBS.get(`${primary.vaultId}/${replacement}`);
		expect(await stored?.text()).toBe("new");
		await runInDurableObject(stub, async (_instance, state) => {
			expect(state.storage.sql.exec("SELECT storage_used_bytes FROM coordinator_state WHERE id = 1").one())
				.toEqual({ storage_used_bytes: 3 });
		});
	});

	it("garbage-collects an uncommitted staged blob", async () => {
		const { stub, blobId, blobs } = await createStagedSyncSession(testId("staged-gc"));
		await runInDurableObject(stub, async (instance, state) => {
			const { sql } = state.storage;
			sql.exec("UPDATE blobs SET delete_after = ? WHERE blob_id = unhex(?, '-')", Date.now() - 1, blobId);
			await instance.runGc();
			expect(sql.exec("SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')", blobId).toArray()).toEqual([]);
		});
		await expectStatus(blobs.get(blobId), 404);
	});
});
