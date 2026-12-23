import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";

import type { SyncRepairResult } from "../../../engine";
import { registerCoordinatorAdminRoutes } from "./admin-routes";

const vaultId = crypto.randomUUID();

function buildApp(adminToken: string | undefined = "admin-token") {
  const result: SyncRepairResult = {
    status: "repaired",
    deletedStagedBlobCount: 1,
    remainingStaleStagedBlobCount: 0,
    nextGcAt: null,
    pause: null,
  };
  const repairSyncState = vi.fn(async (_vaultId: string) => result);
  const readSyncPause = vi.fn(async () => null);
  const setSyncPause = vi.fn(async (_vaultId: string, _reason: string | null) =>
    Response.json({ syncPause: null }),
  );
  const app = new Hono();
  registerCoordinatorAdminRoutes(app, {
    coordinatorClient: { repairSyncState, readSyncPause, setSyncPause },
    adminToken,
  });
  return { app, repairSyncState, readSyncPause, setSyncPause };
}

describe("admin sync authorization", () => {
  it.each(["sync-state", "sync-pause", "sync-resume", "sync-repair"])(
    "checks authorization before coordinator access for %s",
    async (action) => {
      for (const [token, authorization, status] of [
        ["", undefined, 404],
        ["admin-token", undefined, 401],
        ["admin-token", "Bearer wrong-token", 401],
      ] as const) {
        const { app, repairSyncState, setSyncPause, readSyncPause } = buildApp(token);
        const response = await app.request(`/admin/v1/vaults/${vaultId}/${action}`, {
          method: action === "sync-state" ? "GET" : "POST",
          headers: authorization ? { authorization } : {},
        });
        expect(response.status).toBe(status);
        expect(repairSyncState).not.toHaveBeenCalled();
        expect(setSyncPause).not.toHaveBeenCalled();
        expect(readSyncPause).not.toHaveBeenCalled();
      }
    },
  );
});

describe("admin sync repair route", () => {
  it("returns the coordinator result", async () => {
    const { app, repairSyncState } = buildApp();
    const response = await app.request(`/admin/v1/vaults/${vaultId}/sync-repair`, {
      method: "POST",
      headers: { authorization: "Bearer admin-token" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "repaired" });
    expect(repairSyncState).toHaveBeenCalledWith(vaultId);
  });

  it("returns a stable conflict for manual repair", async () => {
    const { app, repairSyncState } = buildApp();
    vi.mocked(repairSyncState).mockResolvedValue({
      status: "manual_repair_required",
      deletedStagedBlobCount: 0,
      remainingStaleStagedBlobCount: 1,
      nextGcAt: null,
      pause: { pausedAt: 1, reason: "staged blob remained staged" },
      issue: "referenced_staged_blob",
    });
    const response = await app.request(`/admin/v1/vaults/${vaultId}/sync-repair`, {
      method: "POST",
      headers: { authorization: "Bearer admin-token" },
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      error: "sync_repair_required",
      status: "manual_repair_required",
    });
  });
});

describe("admin sync pause routes", () => {
  it("validates the reason and forwards pause and resume", async () => {
    const { app, setSyncPause } = buildApp();
    const headers = { authorization: "Bearer admin-token", "content-type": "application/json" };
    const invalid = await app.request(`/admin/v1/vaults/${vaultId}/sync-pause`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: " " }),
    });
    expect(invalid.status).toBe(400);
    expect(setSyncPause).not.toHaveBeenCalled();
    const paused = await app.request(`/admin/v1/vaults/${vaultId}/sync-pause`, {
      method: "POST",
      headers,
      body: JSON.stringify({ reason: "excessive requests" }),
    });
    expect(paused.status).toBe(200);
    expect(setSyncPause).toHaveBeenLastCalledWith(vaultId, "excessive requests");
    const resumed = await app.request(`/admin/v1/vaults/${vaultId}/sync-resume`, {
      method: "POST",
      headers,
    });
    expect(resumed.status).toBe(200);
    expect(setSyncPause).toHaveBeenLastCalledWith(vaultId, null);
  });
});
