import type { SharingService } from "../features/sharing/application";
import { registerSharingRoutes } from "../features/sharing/adapters/routes";
import { Hono } from "hono";
import { cors } from "hono/cors";

import type { AuthProviders } from "../features/auth/page-data";
import { registerAuthPageRoutes } from "../features/auth/page-routes";
import type { AuthHttpHandler } from "../features/auth/routes";
import { registerAuthRoutes } from "../features/auth/routes";
import type { SessionReader } from "../features/auth/session";
import { onError } from "./errors";
import { createRequireTrustedWriteOrigin } from "../platform/http/trusted-write-origin";
import { registerPluginVersionRoutes } from "../features/plugin-version/routes";
import { registerRedirectRoutes } from "../features/redirect/routes";
import type { IssueSyncToken } from "../features/sync-access/application";
import { mapSyncAccessApplicationError } from "../features/sync-access/adapters/inbound/http/error-mapper";
import { registerSyncAccessRoutes } from "../features/sync-access/adapters/inbound/http/routes";
import type {
	DownloadBlob,
	UploadBlob,
} from "../features/sync-blob-transfer/application";
import { mapBlobTransferApplicationError } from "../features/sync-blob-transfer/adapters/inbound/http/error-mapper";
import { registerBlobTransferRoutes } from "../features/sync-blob-transfer/adapters/inbound/http/routes";
import { registerCoordinatorAdminRoutes } from "../features/sync-coordinator/adapters/inbound/http/admin-routes";
import {
	registerCoordinatorProxyRoutes,
	type CoordinatorRequestTokenVerifier,
} from "../features/sync-coordinator/adapters/inbound/http/proxy-routes";
import type { CoordinatorProxyRepository } from "../features/sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import { registerVaultRoutes } from "../features/vault/adapters/inbound/http/routes";
import { mapVaultApplicationError } from "../features/vault/adapters/inbound/http/error-mapper";
import type { VaultService } from "../features/vault/application";

export type AppDependencies = {
	sharing: SharingService;
	authHttpHandler: AuthHttpHandler;
	sessionReader: SessionReader;
	syncTokenIssuer: IssueSyncToken;
	syncTokenRequestVerifier: CoordinatorRequestTokenVerifier;
	uploadBlob: UploadBlob;
	downloadBlob: DownloadBlob;
	coordinatorProxyRepository: CoordinatorProxyRepository;
	vaultService: VaultService;
	routes?: {
		register(app: Hono, context: {
			sessionReader: SessionReader;
			requireTrustedWriteOrigin: ReturnType<typeof createRequireTrustedWriteOrigin>;
		}): void;
		mapError(error: unknown): Response | undefined;
	};
};

export type AppConfig = {
	corsOrigin: string;
	authBaseUrl: string;
	authProviders: AuthProviders;
	adminToken?: string;
};

export type { VaultRecord } from "../features/vault/application";

export function createApp(deps: AppDependencies, config: AppConfig): Hono {
	const app = new Hono();

	app.use(
		"*",
		cors({
			origin: config.corsOrigin,
			credentials: true,
		}),
	);

	registerAuthPageRoutes(app, config.authProviders);
	registerAuthRoutes(app, deps.authHttpHandler, config.authBaseUrl);
	app.get("/health", (c) =>
		c.json({
			ok: true,
			service: "synch-api",
		}),
	);
	registerPluginVersionRoutes(app);
	registerRedirectRoutes(app);
	registerSyncAccessRoutes(app, {
		syncTokenIssuer: deps.syncTokenIssuer,
		sessionReader: deps.sessionReader,
	});
	const requireTrustedWriteOrigin = createRequireTrustedWriteOrigin([
		new URL(config.authBaseUrl).origin,
		config.corsOrigin,
	]);
	registerSharingRoutes(app, {
		sharing: deps.sharing,
		sessionReader: deps.sessionReader,
		requireTrustedWriteOrigin,
	});
	registerVaultRoutes(app, {
		vaultService: deps.vaultService,
		sessionReader: deps.sessionReader,
		requireTrustedWriteOrigin,
	});
	deps.routes?.register(app, { sessionReader: deps.sessionReader, requireTrustedWriteOrigin });
	registerBlobTransferRoutes(app, {
		uploadBlob: deps.uploadBlob,
		downloadBlob: deps.downloadBlob,
	});
	registerCoordinatorProxyRoutes(app, {
		syncTokenVerifier: deps.syncTokenRequestVerifier,
		coordinatorProxyRepository: deps.coordinatorProxyRepository,
	});
	registerCoordinatorAdminRoutes(app, {
		coordinatorProxyRepository: deps.coordinatorProxyRepository,
		adminToken: config.adminToken,
	});

	app.notFound((c) =>
		c.json(
			{
				error: "not_found",
				message: "unknown route",
			},
			404,
		),
	);

	app.onError(
		(error, c) =>
			mapSyncAccessApplicationError(error) ??
			mapBlobTransferApplicationError(error) ??
			mapVaultApplicationError(error) ??
			deps.routes?.mapError(error) ??
			onError(error, c),
	);

	return app;
}
