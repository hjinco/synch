import { afterEach, expect, it } from "vitest";
import {
  closeAllTestSqliteCoordinators,
  createSqliteCoordinator,
} from "../helpers/sqlite-coordinator";

afterEach(closeAllTestSqliteCoordinators);

it("keeps simulated in-memory databases isolated from file-backed coordinators", async () => {
  const file = await createSqliteCoordinator();
  const memory = await createSqliteCoordinator(undefined, undefined, "memory");
  expect(file.sqlite.query("PRAGMA journal_mode").values()).toEqual([["wal"]]);
  expect(memory.sqlite.query("PRAGMA journal_mode").values()).toEqual([["memory"]]);
  expect(memory.sqlite.query("PRAGMA foreign_keys").values()).toEqual([[1]]);
  memory.sqlite.exec("CREATE TABLE simulation_only (id INTEGER PRIMARY KEY)");
  for (const storage of ["memory", "file"] as const) {
    const fresh = await createSqliteCoordinator(undefined, undefined, storage);
    expect(
      fresh.sqlite.query("SELECT name FROM sqlite_master WHERE name='simulation_only'").values(),
    ).toEqual([]);
  }
});
