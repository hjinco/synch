import { vaultParams } from "../../../platform/http/vault-params";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";

import type { CoordinatorClient } from "../coordinator-client";

export function registerCoordinatorAdminRoutes(
  app: Hono,
  deps: {
    coordinatorClient: Pick<
      CoordinatorClient,
      "repairSyncState" | "readSyncPause" | "setSyncPause"
    >;
    adminToken?: string;
  },
): void {
  app.use("/admin/v1/vaults/:vaultId/*", async (c, next) => {
    const expectedToken = deps.adminToken?.trim() ?? "";
    if (!expectedToken) return c.json({ error: "not_found" }, 404);
    if (!hasAdminAuthorization(c.req.raw, expectedToken))
      return c.json({ error: "unauthorized" }, 401);
    await next();
  });
  app.get("/admin/v1/vaults/:vaultId/sync-state", vaultParams, async (c) =>
    c.json({ syncPause: await deps.coordinatorClient.readSyncPause(c.req.valid("param").vaultId) }),
  );
  app.post(
    "/admin/v1/vaults/:vaultId/sync-pause",
    vaultParams,
    zValidator("json", z.object({ reason: z.string().trim().min(1).max(500) })),
    (c) =>
      deps.coordinatorClient.setSyncPause(c.req.valid("param").vaultId, c.req.valid("json").reason),
  );
  app.post("/admin/v1/vaults/:vaultId/sync-resume", vaultParams, (c) =>
    deps.coordinatorClient.setSyncPause(c.req.valid("param").vaultId, null),
  );
  app.post("/admin/v1/vaults/:vaultId/sync-repair", vaultParams, async (c) => {
    const { vaultId } = c.req.valid("param");
    const result = await deps.coordinatorClient.repairSyncState(vaultId);
    if (result.status === "manual_repair_required") {
      return c.json({ error: "sync_repair_required", ...result }, 409);
    }
    return c.json(result);
  });
}

function hasAdminAuthorization(request: Request, expectedToken: string): boolean {
  const header = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  return header.startsWith(prefix)
    ? constantTimeEqual(header.slice(prefix.length), expectedToken)
    : false;
}

function constantTimeEqual(left: string, right: string): boolean {
  let difference = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}
