import { communityAuth, communityPolicy, inlineVaultPurge } from "../../editions/community";
import { CoordinatorProxyRepository } from "../../../server/features/sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import { isOrganizationVaultsPath, publicUiPaths } from "../../../server/http/public-ui-paths.mjs";
import { serveStatic } from "@hono/node-server/serve-static";
import type { Context, Env } from "hono";
import { createClient } from "@libsql/client";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { migrate as migrateLibsql } from "drizzle-orm/libsql/migrator";
import { mkdirSync } from "node:fs";
import path from "node:path";

import type { OidcProviderConfig } from "../../../server/features/auth/policies/oidc";
import { createApiApplication } from "../../../server/composition/api";
import { resolveNodeAsset } from "../../runtimes/node/assets";
import { createLibsqlDb } from "../../runtimes/node/app-db";
import * as schema from "../../../server/db/d1";
import type { BlobObjectStorage } from "../../../server/features/sync-blob-transfer/application/ports/outbound/blob-object-storage";
import { NodeCoordinatorNamespace } from "../../runtimes/node/coordinator-namespace";

const DEFAULT_MIGRATIONS_FOLDER = resolveNodeAsset("drizzle");

const PUBLIC_DIR = resolveNodeAsset("public");

function rewritePublicAssetPath(urlPath: string): string {
  const pathname = urlPath.replace(/\/+$/, "");
  if (publicUiPaths.includes(pathname) || isOrganizationVaultsPath(pathname)) return "_shell.html";
  return pathname.replace(/^\/+/, "");
}

export interface NodeRuntimeConfig {
	dataDir: string;
	publicUrl: string;
	corsOrigin?: string;
	betterAuthSecret: string;
	authAllowedEmails?: string;
	/** Left unset, email/password stays enabled -- see AuthFeatureConfig.emailAndPassword. */
	emailAndPassword?: "enabled" | "disabled";
	oidc?: OidcProviderConfig;
	googleClientId?: string;
	googleClientSecret?: string;
	githubClientId?: string;
	githubClientSecret?: string;
	syncTokenSecret: string;
	syncTokenTtlSeconds?: number;
	versionHistoryRetentionDays?: number;
	blobStorage: BlobObjectStorage;
	/** Defaults to the drizzle/*.sql folder shared with the D1 (Cloudflare) backend. */
	migrationsFolder?: string;
}

/** Opens the Node Community app database and starts its sharing refresh timer. */
export async function createNodeRuntime(config: NodeRuntimeConfig) {
	mkdirSync(config.dataDir, { recursive: true });
	const appDbPath = path.join(config.dataDir, "app.db");
	const client = createClient({ url: `file:${appDbPath}` });
	await migrateLibsql(drizzleLibsql(client, { schema }), {
		migrationsFolder: config.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER,
	});
	const db = createLibsqlDb(client);

	const publicOrigin = new URL(config.publicUrl).origin;
	const corsOrigin = config.corsOrigin ?? publicOrigin;

	const policy = communityPolicy(config.versionHistoryRetentionDays);
	const coordinatorNamespace = new NodeCoordinatorNamespace(config.dataDir, {
		...policy,
		db,
		blobStorage: config.blobStorage,
		syncTokenSecret: config.syncTokenSecret,
		syncTokenTtlSeconds: config.syncTokenTtlSeconds,
	});
	const coordinator = new CoordinatorProxyRepository(coordinatorNamespace);
	const application = createApiApplication(
		{
			db,
			blobStorage: config.blobStorage,
			coordinator,
			policyReader: policy.policyReader,
			vaultPurgeQueue: inlineVaultPurge(db, coordinator),
		},
		{
			corsOrigin,
			auth: {
				baseURL: config.publicUrl,
				trustedOrigins: [publicOrigin, corsOrigin],
				devMode: false,
				emailVerification: communityAuth.emailVerification,
				secret: config.betterAuthSecret,
				allowedEmails: config.authAllowedEmails,
				googleClientId: config.googleClientId,
				googleClientSecret: config.googleClientSecret,
				githubClientId: config.githubClientId,
				githubClientSecret: config.githubClientSecret,
				oidc: config.oidc,
				emailAndPassword: config.emailAndPassword,
			},
			syncTokenSecret: config.syncTokenSecret,
			syncTokenTtlSeconds: config.syncTokenTtlSeconds,
		},
	);

	const servePublicAsset = serveStatic<Env>({
		root: PUBLIC_DIR,
		rewriteRequestPath: rewritePublicAssetPath,
	});
	// Fallback only: `GET *` would also match API routes and run if a handler
	// called `next()`. `notFound` runs only when no route matched.
	application.app.notFound(async (c: Context<Env, string>) => {
		if (c.req.method === "GET" || c.req.method === "HEAD") {
			const asset = await servePublicAsset(c, async () => {});
			if (asset) {
				return asset;
			}
		}
		return c.json({ error: "not_found", message: "unknown route" }, 404);
	});

	const sharingRefreshTimer = setInterval(() => {
		void application
			.flushSharingRefreshes()
			.catch((error) => console.error("sharing refresh retry failed", error));
	}, 5 * 60 * 1000);
	sharingRefreshTimer.unref();
	return {
		fetch: (request: Request) => application.app.fetch(request),
		coordinatorNamespace,
		syncTokenVerifier: application.syncTokenVerifier,
		dispose: () => {
			clearInterval(sharingRefreshTimer);
			coordinatorNamespace.closeAll();
			void client.close();
		},
	};
}

export type NodeRuntime = Awaited<ReturnType<typeof createNodeRuntime>>;
