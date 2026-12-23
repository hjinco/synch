import { testId } from "../../helpers/uuid";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { createAuthorizedSyncSession, commitMutation, uploadBlock } from "./helpers";

describe("sync durable object health integration", () => {
  it("flushes a compact vault health summary to D1", async () => {
    const { primary, stub, session, token } = await createAuthorizedSyncSession(
      testId("local-vault-health"),
    );
    const created = await uploadBlock(token.token, {
      mutationId: testId("health-summary-commit"),
      entryId: testId("entry-health"),
      baseRevision: 0,
      metadata: "meta-health",
    });

    await commitMutation(stub, session, created);

    await runInDurableObject(stub, async (instance) => {
      await instance.flushHealthSummary();
    });

    const row = await env.DB.prepare(
      `
			SELECT
				health_status,
				health_reasons_json,
				current_cursor,
				entry_count,
				active_local_vault_count,
				last_commit_at,
				last_flushed_at
			FROM vault_sync_status
			WHERE vault_id = ?
			`,
    )
      .bind(primary.vaultId)
      .first<{
        health_status: string;
        health_reasons_json: string;
        current_cursor: number;
        entry_count: number;
        active_local_vault_count: number;
        last_commit_at: number | null;
        last_flushed_at: number;
      }>();

    expect(row).toEqual(
      expect.objectContaining({
        health_status: "ok",
        health_reasons_json: "[]",
        current_cursor: 1,
        entry_count: 1,
        active_local_vault_count: 0,
      }),
    );
    expect(row?.last_commit_at).toEqual(expect.any(Number));
    expect(row?.last_flushed_at).toEqual(expect.any(Number));
  });
});
