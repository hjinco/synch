import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import {
  apiRequest,
  initializeCoordinatorState,
  issueSyncToken,
  signUpAndCreateVault,
} from "../../helpers/api";
import { json, object, plan, transferClient } from "../../helpers/v3-client";
import { uploadBlob } from "./helpers";

describe("sync durable object maintenance integration", () => {
  it("drains due maintenance jobs from the durable object alarm", async () => {
    const primary = await signUpAndCreateVault();
    const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
    const token = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("local-vault-alarm"),
    );
    const blobId = crypto.randomUUID();
    const client = transferClient(apiRequest, token.token);
    const upload = plan({ ...object("block", 48), blobId });
    expect(await json(client.begin(upload))).toMatchObject({ phase: "sealed" });
    expect((await client.cancel(upload)).status).toBe(204);

    const scheduled = await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ key: string }>("SELECT key FROM maintenance_jobs ORDER BY key ASC")
        .toArray();
      return {
        keys: rows.map((row) => row.key),
        alarm: await state.storage.getAlarm(),
      };
    });

    expect(scheduled.keys).toContain("blob_gc");
    expect(scheduled.alarm).toEqual(expect.any(Number));

    await runInDurableObject(stub, async (instance, state) => {
      const expiredAt = Date.now() - 1;
      state.storage.sql.exec(
        "UPDATE blobs SET delete_after = ? WHERE blob_id = unhex(?, '-')",
        expiredAt,
        blobId,
      );
      state.storage.sql.exec(
        "UPDATE maintenance_jobs SET due_at = ? WHERE key = 'blob_gc'",
        expiredAt,
      );

      await instance.alarm();
      const deferred = state.storage.sql
        .exec<{ due_at: number }>("SELECT due_at FROM maintenance_jobs WHERE key = 'blob_gc'")
        .one().due_at;
      expect(deferred).toBeGreaterThan(Date.now());
      const clock = vi.spyOn(Date, "now").mockReturnValue(deferred + 1);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }

      const blob = state.storage.sql
        .exec("SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')", blobId)
        .toArray()[0];
      const remainingJobs = state.storage.sql
        .exec<{ key: string }>("SELECT key FROM maintenance_jobs ORDER BY key ASC")
        .toArray();
      expect(blob).toBeUndefined();
      expect(remainingJobs).toEqual([]);
    });

    const row = await env.DB.prepare(
      "SELECT vault_id, staged_blob_count FROM vault_sync_status WHERE vault_id = ?",
    )
      .bind(primary.vaultId)
      .first<{ vault_id: string; staged_blob_count: number }>();
    expect(row).toEqual({
      vault_id: primary.vaultId,
      staged_blob_count: 0,
    });
  });

  it("retries a quota-limited PUT after reclaiming eligible bytes without changing the HTTP contract", async () => {
    const primary = await signUpAndCreateVault();
    const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
    const token = await issueSyncToken(primary.sessionCookie, primary.vaultId, testId("pressure"));
    await uploadBlob(primary.vaultId, token.token, testId("abandoned"), "o".repeat(48));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE coordinator_state SET storage_limit_bytes = 48 WHERE id = 1");
      state.storage.sql.exec(
        "UPDATE blobs SET delete_after = 1 WHERE blob_id = unhex(?, '-')",
        testId("abandoned"),
      );
    });

    const client = transferClient(apiRequest, token.token);
    const replacement = plan({ ...object("block", 48), blobId: testId("replacement") });
    expect(await json(client.begin(replacement))).toMatchObject({ phase: "sealed" });
    expect(await env.SYNC_BLOBS.head(primary.vaultId + "/" + testId("abandoned"))).toBeNull();
    await runInDurableObject(stub, async (_instance, state) => {
      expect(
        state.storage.sql
          .exec("SELECT storage_used_bytes FROM coordinator_state WHERE id = 1")
          .one(),
      ).toEqual({ storage_used_bytes: 48 });
    });
  });

  it("garbage-collects an uncommitted staged blob", async () => {
    const primary = await signUpAndCreateVault();
    await initializeCoordinatorState(primary.vaultId);
    const token = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("local-vault-blob"),
    );
    const stub = env.SYNC_COORDINATOR.getByName(primary.vaultId);
    const blobId = testId("blob-staged-gc");

    await uploadBlob(primary.vaultId, token.token, blobId, "staged blob");

    await runInDurableObject(stub, async (instance, state) => {
      const expiredAt = Date.now() - 1;
      state.storage.sql.exec(
        "UPDATE blobs SET delete_after = ? WHERE blob_id = unhex(?, '-')",
        expiredAt,
        blobId,
      );

      await instance.runGc();
    });

    expect(await env.SYNC_BLOBS.head(`${primary.vaultId}/${blobId}`)).toBeNull();

    const blobRow = await runInDurableObject(stub, async (_instance, state) => {
      return state.storage.sql
        .exec("SELECT blob_id FROM blobs WHERE blob_id = unhex(?, '-')", blobId)
        .toArray()[0];
    });
    expect(blobRow).toBeUndefined();
  });
});
