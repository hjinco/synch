import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import { WasmRuntime } from "@synch/sync-runtime/testing";
import { CliAppContext } from "../app/context";
import { runSync } from "./sync";

it.each([
  { drained: true, pending: false, exit: 0 },
  { drained: false, pending: false, exit: 1 },
  { drained: true, pending: true, exit: 1 },
])("returns $exit after a scan with drained=$drained and pending=$pending", async ({ drained, pending, exit }) => {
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
    vi.spyOn(ctx.remoteVaultManager, "getActiveSession").mockReturnValue({
      summary: { vaultId: "vault", vaultName: "vault", activeKeyVersion: 1, bootstrappedAt: null },
      remoteVaultKey: new Uint8Array(32),
    });
    vi.spyOn(ctx.remoteVaultManager, "getRemoteVaultId").mockReturnValue("vault");
    const engine = WasmRuntime.prototype;
    vi.spyOn(engine, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(engine, "syncNow").mockResolvedValue(drained);
    vi.spyOn(engine, "hasPendingMutations").mockResolvedValue(pending);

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
