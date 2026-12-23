import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { DurableObjectCoordinatorStorageHandle } from "../../../src/deploy/runtimes/cloudflare/storage-handle";
import type { V3Mutation } from "../../../src/server/engine";
import { CoordinatorHealthStore } from "../../../src/server/engine/adapters/sqlite/health-store";
import { envelope } from "../../helpers/metadata-envelope";
import { restoredSessions, uploadPlan } from "../../helpers/upload-sessions";
import { testId } from "../../helpers/uuid";
import { sealUpload } from "../../helpers/v3-commit";

it.each(["before", "after"])(
  "bounds Durable SQLite rows for 100 uploads %s the first health snapshot, edits and retries",
  async (when) => {
    const vaultId = crypto.randomUUID();
    const stub = env.SYNC_COORDINATOR.getByName(vaultId);
    await runInDurableObject(stub, async (_instance, state) => {
      const author = {
        vaultId,
        userId: "user",
        localVaultId: testId("device"),
        sid: "sid",
        authExpiresAt: Number.MAX_SAFE_INTEGER,
      };
      const handle = new DurableObjectCoordinatorStorageHandle(state.storage);
      let now = 100;
      const { stores, uploads, commitV3 } = restoredSessions(handle, () => now);
      stores.state.ensureVaultState(vaultId, {
        storageLimitBytes: 1_000_000_000,
        versionHistoryRetentionDays: 1,
      });
      const health = new CoordinatorHealthStore(handle, { count: () => 0 });
      if (when === "after") {
        expect(health.readHealthSnapshot(now, 0)).toMatchObject({
          entryCount: 0,
          liveBlobCount: 0,
        });
      }

      const exec = vi.spyOn(state.storage.sql, "exec");
      // Read native cursor counters after Drizzle has consumed the results.
      function checkRows(maxReads: number, maxWrites: number) {
        let reads = 0;
        let writes = 0;
        for (const result of exec.mock.results) {
          if (result.type !== "return") throw new Error("SQLite call failed");
          reads += result.value.rowsRead;
          writes += result.value.rowsWritten;
        }
        expect(reads).toBeGreaterThan(0);
        expect(reads).toBeLessThanOrEqual(maxReads);
        expect(writes).toBeLessThanOrEqual(maxWrites);
        exec.mockClear();
      }

      try {
        const files: V3Mutation[] = [];
        for (let i = 0; i < 100; i++) {
          files.push(
            await sealUpload(uploads, author, {
              ...uploadPlan("file-" + i),
              entryId: testId("entry-" + i),
            }),
          );
        }
        expect((await commitV3(author, { mutations: files })).broadcastCursor).toBe(100);
        // Once initialized, each new entry and each promotion touches one state row.
        const transitions = when === "after" ? 2 * files.length : 0;
        checkRows(3103 + transitions, 2612 + transitions);

        expect(health.readHealthSnapshot(now, 0)).toMatchObject({
          entryCount: 100,
          liveBlobCount: 100,
        });
        // Only the first snapshot can scan the live rows and install the triggers.
        if (when === "before") checkRows(2 * files.length + 10, 7);
        else checkRows(10, 0);

        const edits = files.map((file, i) => ({
          ...file,
          transferId: undefined,
          baseRevision: 1,
          mutationId: testId("edit-" + i),
          encryptedMetadata: envelope("edit-" + i),
        }));
        const accepted = await commitV3(author, { mutations: edits });
        expect(accepted.broadcastCursor).toBe(200);
        checkRows(305, 1107);
        expect(await commitV3(author, { mutations: edits.toReversed() })).toEqual({
          ...accepted,
          results: accepted.results.toReversed(),
          broadcastCursor: null,
        });
        checkRows(102, 0);

        // The first batch shares the earlier edit's bucket. The second opens a new one.
        for (const { base, at, cursor, maxWrites } of [
          { base: 2, at: 100, cursor: 300, maxWrites: 209 },
          { base: 102, at: 100 + 5 * 60_000, cursor: 400, maxWrites: 216 },
        ]) {
          now = at;
          const repeated = edits.map((_, i) => ({
            ...edits[0],
            baseRevision: base + i,
            mutationId: testId("repeat-" + (base + i)),
            encryptedMetadata: envelope("repeat-" + (base + i)),
          }));
          expect((await commitV3(author, { mutations: repeated })).broadcastCursor).toBe(cursor);
          expect(
            exec.mock.calls.filter(([query]) => /insert into "entry_versions"/i.test(query)),
          ).toHaveLength(1);
          checkRows(10, maxWrites);
        }
        expect(stores.versions.listEntryVersions(edits[0].entryId, null, now, 10)).toMatchObject([
          { sourceRevision: 103, encryptedMetadata: envelope("repeat-102") },
          { sourceRevision: 2, encryptedMetadata: edits[0].encryptedMetadata },
        ]);
        expect(stores.entries.readEntry(edits[0].entryId)).toMatchObject({
          revision: 202,
          encryptedMetadata: envelope("repeat-201"),
        });
        exec.mockClear();
        expect(health.readHealthSnapshot(now, 0)).toMatchObject({
          entryCount: 100,
          liveBlobCount: 100,
        });
        checkRows(10, 0);
      } finally {
        exec.mockRestore();
      }
    });
  },
);
