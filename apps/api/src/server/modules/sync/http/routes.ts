import { createTransferRoutes, type TransferOperations } from "../v3/routes";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { vaultParams } from "../../../platform/http/vault-params";

import type { CoordinatorApi } from "../coordinator-api";
import type { SocketSession } from "../../../engine";
import { onError } from "../../../http/errors";
import { readSyncTokenFromRequest } from "../access/request-auth";
import { mapSyncCoordinatorApplicationError } from "./error-mapper";

export type CoordinatorHttpServices = Pick<
  CoordinatorApi,
  | "setSyncPause"
  | "repairSyncState"
  | "readSyncPause"
  | "applyVaultPolicy"
  | "purgeVault"
  | "prepareSocketSession"
  | "completeSocketOpen"
  | "assertSessionAccess"
>;

export type CoordinatorSocketHandshake = {
  openSocket(
    request: Request,
    session: SocketSession,
    onOpen: () => Promise<void>,
  ): Promise<Response>;
};

const policyLimitsSchema = z.object({
  storageLimitBytes: z.number().int().nonnegative(),
  versionHistoryRetentionDays: z.number().int().nonnegative(),
});

export function createCoordinatorApp(deps: {
  services: CoordinatorHttpServices;
  transfers?: TransferOperations;
  /** Native listeners accept upgrades before the request reaches the coordinator. */
  socketHandshake: CoordinatorSocketHandshake | null;
  authorize?: (token: string | null, vaultId: string) => Promise<unknown>;
  refreshSharing?: (vaultId: string) => Promise<void>;
  canApplyFullPolicy?: (vaultId: string) => Promise<boolean>;
}) {
  const app = new Hono();
  if (deps.transfers) app.route("/v1/sync", createTransferRoutes(deps.transfers));
  app.post(
    "/internal/v1/vaults/:vaultId/sync-pause",
    vaultParams,
    zValidator("json", z.object({ reason: z.string().trim().min(1).max(500) })),
    (c) =>
      c.json(deps.services.setSyncPause(c.req.valid("param").vaultId, c.req.valid("json").reason)),
  );
  app.post("/internal/v1/vaults/:vaultId/sync-resume", vaultParams, (c) =>
    c.json(deps.services.setSyncPause(c.req.valid("param").vaultId, null)),
  );
  app.post("/internal/v1/vaults/:vaultId/sync-resume-client", vaultParams, (c) =>
    c.json(deps.services.setSyncPause(c.req.valid("param").vaultId, null, "client")),
  );
  app.post("/internal/v1/vaults/:vaultId/authorize", vaultParams, async (c) => {
    if (!deps.authorize) return c.json({ error: "access_unavailable" }, 503);
    await deps.authorize(readSyncTokenFromRequest(c.req.raw), c.req.valid("param").vaultId);
    return c.json({ ok: true });
  });
  app.post("/internal/v1/vaults/:vaultId/sharing-refresh", vaultParams, async (c) => {
    await deps.refreshSharing?.(c.req.valid("param").vaultId);
    return c.json({ ok: true });
  });

  app.post("/internal/v1/vaults/:vaultId/sync-repair", vaultParams, async (c) => {
    const { vaultId } = c.req.valid("param");
    return c.json(await deps.services.repairSyncState(vaultId));
  });

  app.get("/internal/v1/vaults/:vaultId/sync-state", vaultParams, async (c) => {
    const { vaultId } = c.req.valid("param");
    return c.json({ syncPause: deps.services.readSyncPause(vaultId) });
  });

  app.put(
    "/internal/v1/vaults/:vaultId/policy",
    vaultParams,
    zValidator(
      "json",
      z.object({
        limits: policyLimitsSchema,
      }),
    ),
    async (c) => {
      const { vaultId } = c.req.valid("param");
      const body = c.req.valid("json");
      await deps.refreshSharing?.(vaultId);
      const fullPolicy = !deps.canApplyFullPolicy || (await deps.canApplyFullPolicy(vaultId));
      const result = await deps.services.applyVaultPolicy(
        vaultId,
        body.limits,
        fullPolicy ? "full" : "storageOnly",
      );
      return c.json(result);
    },
  );

  app.post("/internal/v1/vaults/:vaultId/purge", vaultParams, async (c) => {
    const { vaultId } = c.req.valid("param");
    await deps.services.purgeVault(vaultId);
    return new Response(null, { status: 204 });
  });

  app.get("/v1/vaults/:vaultId/socket", vaultParams, async (c) => {
    const request = c.req.raw;
    if (!deps.socketHandshake || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return c.json(
        {
          error: "bad_request",
          message: "expected websocket upgrade",
        },
        400,
      );
    }

    const { vaultId } = c.req.valid("param");
    const session = await deps.services.prepareSocketSession(
      readSyncTokenFromRequest(request),
      vaultId,
    );
    deps.services.assertSessionAccess(session);
    return deps.socketHandshake.openSocket(request, session, () =>
      deps.services.completeSocketOpen(session),
    );
  });
  app.notFound((c) =>
    c.json(
      {
        error: "not_found",
        message: "unknown sync coordinator route",
      },
      404,
    ),
  );

  app.onError((error, c) => mapSyncCoordinatorApplicationError(error) ?? onError(error, c));

  return app;
}
