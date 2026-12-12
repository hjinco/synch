import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { blobParams, vaultParams } from "../../../platform/http/vault-params";

import type { CoordinatorApi } from "../coordinator-api";
import type { SocketSession } from "../../../engine";
import { onError } from "../../../http/errors";
import {
	BLOB_SIZE_HEADER,
	parseBlobSizeHeader,
} from "../../../platform/http/blob-size";
import { readSyncTokenFromRequest } from "../access/request-auth";
import { mapSyncCoordinatorApplicationError } from "./error-mapper";

export type CoordinatorHttpServices = Pick<CoordinatorApi,
	| "setSyncPause" | "repairSyncState" | "readSyncPause"
	| "stageBlob" | "abortStagedBlob" | "canReadBlob" | "applyVaultPolicy" | "purgeVault"
	| "prepareSocketSession" | "completeSocketOpen" | "assertSessionAccess"
>;

export type CoordinatorSocketHandshake = {
	openSocket(request: Request, session: SocketSession): Promise<Response>;
};

const policyLimitsSchema = z.object({
	storageLimitBytes: z.number().int().nonnegative(),
	maxFileSizeBytes: z.number().int().nonnegative(),
	versionHistoryRetentionDays: z.number().int().nonnegative(),
});

export function createCoordinatorApp(deps: {
	services: CoordinatorHttpServices;
	socketHandshake: CoordinatorSocketHandshake;
	authorize?: (token: string | null, vaultId: string) => Promise<unknown>;
	refreshSharing?: (vaultId: string) => Promise<void>;
	canApplyPolicy?: (vaultId: string) => Promise<boolean>;
}) {
	const app = new Hono();
	app.post("/internal/v1/vaults/:vaultId/sync-pause",
		vaultParams,
		zValidator("json", z.object({ reason: z.string().trim().min(1).max(500) })),
		(c) => c.json(deps.services.setSyncPause(c.req.valid("param").vaultId, c.req.valid("json").reason)),
	);
	app.post("/internal/v1/vaults/:vaultId/sync-resume", vaultParams, (c) =>
		c.json(deps.services.setSyncPause(c.req.valid("param").vaultId, null)),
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

	app.post(
		"/internal/v1/vaults/:vaultId/sync-repair",
		vaultParams,
		async (c) => {
			const { vaultId } = c.req.valid("param");
			return c.json(await deps.services.repairSyncState(vaultId));
		},
	);

	app.get(
		"/internal/v1/vaults/:vaultId/sync-state",
		vaultParams,
		async (c) => {
			const { vaultId } = c.req.valid("param");
			return c.json({ syncPause: deps.services.readSyncPause(vaultId) });
		},
	);

	// The authenticated download handler must not serve logically deleted objects.
	app.get("/internal/v1/vaults/:vaultId/blobs/:blobId", blobParams, async (c) => {
		const { vaultId, blobId } = c.req.valid("param");
		const allowed = await deps.services.canReadBlob(vaultId, blobId, readSyncTokenFromRequest(c.req.raw));
		return new Response(null, { status: allowed ? 204 : 404 });
	});

	app.put(
		"/internal/v1/vaults/:vaultId/blobs/:blobId/stage",
		blobParams,
		async (c) => {
			const { vaultId, blobId } = c.req.valid("param");
			const sizeBytes = parseBlobSizeHeader(
				c.req.raw.headers.get(BLOB_SIZE_HEADER),
			);
			if (sizeBytes === null) {
				return c.json(
					{
						error: "bad_request",
						message: `blob stage requires a valid ${BLOB_SIZE_HEADER} header`,
					},
					400,
				);
			}
			await deps.services.stageBlob(
				readSyncTokenFromRequest(c.req.raw),
				vaultId,
				blobId,
				sizeBytes,
			);
			return new Response(null, { status: 204 });
		},
	);

	app.delete(
		"/internal/v1/vaults/:vaultId/blobs/:blobId/stage",
		blobParams,
		async (c) => {
			const { vaultId, blobId } = c.req.valid("param");
			await deps.services.abortStagedBlob(vaultId, blobId);
			return new Response(null, { status: 204 });
		},
	);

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
			if (deps.canApplyPolicy && !(await deps.canApplyPolicy(vaultId)))
				return c.json({ applied: false });
			const result = await deps.services.applyVaultPolicy(vaultId, body.limits);
			return c.json(result);
		},
	);

	app.post(
		"/internal/v1/vaults/:vaultId/purge",
		vaultParams,
		async (c) => {
			const { vaultId } = c.req.valid("param");
			await deps.services.purgeVault(vaultId);
			return new Response(null, { status: 204 });
		},
	);

	app.get(
		"/v1/vaults/:vaultId/socket",
		vaultParams,
		async (c) => {
			const request = c.req.raw;
			if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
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
			const response = await deps.socketHandshake.openSocket(request, session);
			await deps.services.completeSocketOpen();
			return response;
		},
	);
	app.notFound((c) =>
		c.json(
			{
				error: "not_found",
				message: "unknown sync coordinator route",
			},
			404,
		),
	);

	app.onError(
		(error, c) =>
			mapSyncCoordinatorApplicationError(error) ?? onError(error, c),
	);

	return app;
}
