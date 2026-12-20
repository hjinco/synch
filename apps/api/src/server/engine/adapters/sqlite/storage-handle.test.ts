import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openExclusiveSqliteConnection } from "../../../../deploy/runtimes/bun/storage-handle";

describe("openExclusiveSqliteConnection", () => {
  let dir: string;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets a second process-local connection through the OS file lock only after the first closes", () => {
    dir = mkdtempSync(path.join(tmpdir(), "synch-sqlite-lock-"));
    const filePath = path.join(dir, "vault.sqlite");

    const first = openExclusiveSqliteConnection(filePath);
    expect(first.query("PRAGMA journal_mode").values()[0][0]).toBe("wal");

    expect(() => openExclusiveSqliteConnection(filePath)).toThrow(
      /failed to acquire exclusive lock/,
    );

    expect(first.query("PRAGMA foreign_keys").values()[0][0]).toBe(1);
    const outstanding = first.prepare("SELECT 1");
    first.close(true);
    expect(outstanding.isFinalized).toBe(true);
    const second = openExclusiveSqliteConnection(filePath);
    second.close(true);
  });
});
