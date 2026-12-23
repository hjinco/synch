import { transferBoundary } from "../v3/request";
import { vaultParams } from "../../../platform/http/vault-params";

import type { CoordinatorClient } from "../coordinator-client";
import type { SyncTokenClaims } from "../access/token";
import { Hono } from "hono";

export type CoordinatorRequestTokenVerifier = {
  requireSyncToken(request: Request, expectedVaultId?: string): Promise<SyncTokenClaims>;
};

export function registerCoordinatorProxyRoutes(
  app: Hono,
  deps: {
    syncTokenVerifier: CoordinatorRequestTokenVerifier;
    transferVerifier: CoordinatorRequestTokenVerifier;
    coordinatorClient: CoordinatorClient;
  },
): void {
  // Select the coordinator only from verified claims. It checks the token and live access again.
  const transfers = "/v1/sync/transfers";
  const put = transfers + "/:transferId";
  function proxy(methods: string[], paths: string[], action: "upload" | "fetch") {
    for (const path of paths)
      app.on(methods, path, transferBoundary, async (c) => {
        const request = c.req.raw;
        const { vaultId } = await deps.transferVerifier.requireSyncToken(request);
        return await deps.coordinatorClient[action](vaultId, request);
      });
  }
  // The single-component path also matches /batch. Only control requests
  // and downloads should go through the ordinary fetch binding.
  proxy(["PUT"], [put, put + "/objects/:blobId"], "upload");
  proxy(["GET", "PUT", "POST", "DELETE"], [transfers + "/*", "/v1/sync/roots/*"], "fetch");
  app.get("/v1/vaults/:vaultId/socket", vaultParams, async (c) => {
    const request = c.req.raw;
    const { vaultId } = c.req.valid("param");

    await deps.syncTokenVerifier.requireSyncToken(request, vaultId);
    return await deps.coordinatorClient.fetch(vaultId, request);
  });
}
