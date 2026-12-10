import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CliAppContext } from "../app/context";
import { runWatch } from "./watch";

let temporary: string;
let ctx: CliAppContext;
let running: Promise<number> | undefined;

beforeEach(() => {
  temporary = fs.mkdtempSync(path.join(os.tmpdir(), "synch-watch-command-"));
  ctx = new CliAppContext({
    vaultPath: temporary,
    credentialsPath: path.join(temporary, "credentials.json"),
    logger: { log: vi.fn(), error: vi.fn() },
  });
  vi.spyOn(ctx, "initializeAuth").mockResolvedValue({ state: "verified", token: "test-token" });
  vi.spyOn(ctx, "requireVerifiedAuth").mockImplementation(() => {});
  vi.spyOn(ctx, "openVaultSession").mockResolvedValue();
  vi.spyOn(ctx.runtime, "startWatching").mockResolvedValue();
});

afterEach(async () => {
  ctx.onSyncTerminalStop?.({ type: "sync_paused", error: new Error("paused") });
  await running?.catch(() => {});
  await ctx.close();
  vi.restoreAllMocks();
  fs.rmSync(temporary, { recursive: true, force: true });
  running = undefined;
});

async function startWatching() {
  running = runWatch(ctx);
  await vi.waitFor(() => expect(ctx.logger.log).toHaveBeenCalledWith(
    "Watching for changes. Press Ctrl+C to stop.",
  ));
}

describe("watch command", () => {
  it("forwards filesystem rescans while watching", async () => {
    const request = vi.spyOn(ctx.runtime, "requestReconcile").mockResolvedValue();
    await startWatching();
    ctx.onReconcileRequested?.();
    expect(request).toHaveBeenCalledOnce();
  });

  it("cleans up callbacks when the initial scan fails before networking starts", async () => {
    const error = new Error("scan failed");
    vi.mocked(ctx.runtime.startWatching).mockRejectedValue(error);

    await expect(runWatch(ctx)).rejects.toBe(error);

    expect(ctx.onReconcileRequested).toBeNull();
    expect(ctx.onSyncStatusChange).toBeNull();
    expect(ctx.onSyncTerminalStop).toBeNull();
  });

  it("exits on a terminal startup failure without announcing watch readiness", async () => {
    vi.mocked(ctx.runtime.startWatching).mockImplementation(async () => {
      ctx.onSyncTerminalStop?.({ type: "storage_quota_exceeded" });
    });

    await expect(runWatch(ctx)).resolves.toBe(1);
    expect(ctx.logger.log).not.toHaveBeenCalledWith("Watching for changes. Press Ctrl+C to stop.");
    expect(ctx.onReconcileRequested).toBeNull();
  });

  it.each(["SIGINT", "SIGTERM"] as const)("removes its %s listener after a normal shutdown", async (signal) => {
    const previousListeners = process.listeners(signal);
    await startWatching();

    process.emit(signal);

    await expect(running).resolves.toBe(0);
    expect(process.listeners(signal)).toEqual(previousListeners);
    expect(ctx.onReconcileRequested).toBeNull();
    expect(ctx.onSyncStatusChange).toBeNull();
    expect(ctx.onSyncTerminalStop).toBeNull();
  });
});
