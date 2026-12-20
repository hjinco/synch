import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { trimmedUuid } from "../../../platform/uuid";

import { displayNameFromAuthenticatedUser, type SessionReader } from "../../auth";
import type { IssueSyncToken } from "./token";
import { createEnsureAuthenticatedSession } from "../../../platform/http/authenticated-session";

export function registerSyncAccessRoutes(
  app: Hono,
  deps: { syncTokenIssuer: IssueSyncToken; sessionReader: SessionReader },
): void {
  const ensureAuthenticatedSession = createEnsureAuthenticatedSession(deps.sessionReader);
  app.post(
    "/v1/sync/token",
    ensureAuthenticatedSession,
    zValidator(
      "json",
      z.object({
        vaultId: trimmedUuid,
        localVaultId: trimmedUuid,
        resumeSync: z.boolean().optional(),
      }),
    ),
    async (c) => {
      const body = c.req.valid("json");
      return c.json(
        await deps.syncTokenIssuer.issueSyncToken({
          userId: c.var.user.id,
          sessionId: c.var.authSession.id,
          sessionExpiresAt: c.var.authSession.expiresAt,
          vaultId: body.vaultId,
          localVaultId: body.localVaultId,
          ...(body.resumeSync === true ? { resumeSync: true } : {}),
          displayName: displayNameFromAuthenticatedUser(c.var.user),
        }),
      );
    },
  );
}
