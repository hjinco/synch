import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { CliAppContext } from "../app/context";
import { runSync } from "./sync";

it.each([
  { complete: true, exit: 0 },
  { complete: false, exit: 1 },
])("returns $exit for complete=$complete", async ({ complete, exit }) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "synch-sync-command-"));
  const vaultPath = path.join(temporary, "vault");
  fs.mkdirSync(vaultPath);
  const logger = { log: vi.fn(), error: vi.fn() };
  const ctx = new CliAppContext({
    vaultPath,
    credentialsPath: path.join(temporary, "credentials.json"),
    logger,
  });
  try {
    vi.spyOn(ctx, "initializeAuth").mockResolvedValue({ state: "verified", token: "test-token" });
    vi.spyOn(ctx, "requireVerifiedAuth").mockImplementation(() => {});
    vi.spyOn(ctx, "openVaultSession").mockResolvedValue();
    vi.spyOn(ctx.runtime, "syncOnce").mockImplementation(async report => {
      const scan = { filesScanned: 0, filesQueuedForUpsert: 0, filesQueuedForDelete: 0 };
      report?.(scan);
      return { scan, complete };
    });

    await expect(runSync(ctx)).resolves.toBe(exit);
    expect(logger.log).toHaveBeenCalledWith("Scanned 0 files (0 to upload, 0 to delete).");
    if (exit === 0) {
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining("Sync complete"));
      expect(logger.error).not.toHaveBeenCalled();
    } else {
      expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining("Sync complete"));
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("Sync did not complete"));
    }
  } finally {
    await ctx.close();
    vi.restoreAllMocks();
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
