import { afterEach, expect, it } from "vitest";
import steps from "../../../../../test/fixtures/replication.json";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
  testSession,
} from "../../../../../test/helpers/sqlite-coordinator";
import { createQueries } from "../../application/entries/queries";
import type { Mutation } from "../../domain/replication/types";

afterEach(closeAllTestSqliteCoordinators);

it("matches the Rust device server on retries, mixed batches and bounded pages", async () => {
  const { commitEntries, cursorStore, unitOfWork } = await createSqliteCoordinator();
  const { listStates } = createQueries(() => 100, unitOfWork.stores);
  for (const step of steps) {
    if (step.mutations) {
      const mutations = step.mutations.map(({ op, ...row }): Mutation => {
        if (op !== "upsert" && op !== "delete") throw new Error(`Invalid operation ${op}`);
        return { ...row, op };
      });
      const reply = await commitEntries(testSession(), { mutations });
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
