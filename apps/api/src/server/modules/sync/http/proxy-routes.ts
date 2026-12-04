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
		coordinatorClient: CoordinatorClient;
	},
): void {
	app.get(
		"/v1/vaults/:vaultId/socket",
		vaultParams,
		async (c) => {
			const request = c.req.raw;
			const { vaultId } = c.req.valid("param");

			await deps.syncTokenVerifier.requireSyncToken(request, vaultId);
			return await deps.coordinatorClient.fetch(vaultId, request);
		},
	);
}
