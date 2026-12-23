import { afterEach, expect, it } from "vitest";
import steps from "../../../../../test/fixtures/replication.json";
import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { closeAllTestSqliteCoordinators } from "../../../../../test/helpers/sqlite-coordinator";
import { uploadPlan } from "../../../../../test/helpers/upload-sessions";
import { sealUpload } from "../../../../../test/helpers/v3-commit";
import { author, createTestEngine } from "../../../../../test/helpers/vault-engine";
import { createQueries } from "../../application/entries/queries";
import type { V3Mutation } from "../../domain/replication/v3-mutation";

afterEach(closeAllTestSqliteCoordinators);

it("matches the v3 replication contract on retries, mixed batches and bounded pages", async () => {
  const { engine, sqlite } = await createTestEngine();
  const { cursorStore, unitOfWork } = sqlite;
  const { listStates } = createQueries(() => 100, unitOfWork.stores);
  const sealed = new Map<string, V3Mutation>();
  for (const step of steps) {
    if (step.mutations) {
      const mutations: V3Mutation[] = [];
      for (const { op, blobId: _blobId, encryptedMetadata, ...row } of step.mutations) {
        if (op === "delete") {
          mutations.push({
            ...row,
            op,
            contentRef: null,
            encryptedMetadata: envelope(encryptedMetadata),
          });
        } else if (op === "upsert") {
          let mutation = sealed.get(row.mutationId);
          if (!mutation) {
            const plan = {
              ...uploadPlan(row.mutationId),
              entryId: row.entryId,
              mutationId: row.mutationId,
              baseRevision: row.baseRevision,
            };
            mutation = {
              ...(await sealUpload(engine.uploads, author, plan)),
              encryptedMetadata: envelope(encryptedMetadata),
            };
            sealed.set(row.mutationId, mutation);
          }
          mutations.push(mutation);
        } else {
          throw new Error(`Invalid operation ${op}`);
        }
      }
      const reply = await engine.entries.commitV3(author, { mutations });
      expect(reply.results).toMatchObject(step.results);
      expect(cursorStore.currentCursor()).toBe(step.cursor);
    } else {
      const request = step.list;
      if (step.error !== undefined) {
        expect(() => listStates(request)).toThrow(expect.objectContaining({ code: step.error }));
      } else {
        expect(listStates(request)).toMatchObject(step.page);
      }
    }
  }
});
