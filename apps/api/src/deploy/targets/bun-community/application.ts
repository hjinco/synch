import { runSharingMaintenance } from "../../../server/composition/sharing";
import { createVaultPurgeWorker } from "../../../server/composition/vault";
import { serveStatic } from "hono/bun";
import { createClient } from "@libsql/client";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { migrate as migrateLibsql } from "drizzle-orm/libsql/migrator";
import type { Context, Env } from "hono";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { isOrganizationVaultsPath, publicUiPaths } from "../../../server/http/public-ui-paths.mjs";
import { CoordinatorClient } from "../../../server/modules/sync";
import { communityAuth, communityPolicy } from "../../editions/community";

import { createApiApplication } from "../../../server/composition/api";
import * as schema from "../../../server/db/d1";
import type { OidcProviderConfig } from "../../../server/modules/auth";
import type { BlobObjectRepository } from "../../../server/engine";
import { createLibsqlDb } from "../../runtimes/bun/app-db";
import { resolveBunAsset } from "../../runtimes/bun/assets";
import { BunCoordinatorNamespace } from "../../runtimes/bun/coordinator-namespace";
import { BunTasks } from "../../runtimes/bun/tasks";

const DEFAULT_MIGRATIONS_FOLDER = resolveBunAsset("drizzle");

const PUBLIC_DIR = resolveBunAsset("public");

function rewritePublicAssetPath(urlPath: string): string {
  const pathname = urlPath.replace(/\/+$/, "");
  if (publicUiPaths.includes(pathname) || isOrganizationVaultsPath(pathname)) return "_shell.html";
  return pathname.replace(/^\/+/, "");
}

export interface BunRuntimeConfig {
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
  blobStorage: BlobObjectRepository;
  /** Defaults to the drizzle/*.sql folder shared with the D1 (Cloudflare) backend. */
  migrationsFolder?: string;
}

/** Opens the Bun Community app database and starts its periodic workers. */
export async function createBunRuntime(config: BunRuntimeConfig) {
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
  const coordinatorNamespace = new BunCoordinatorNamespace(config.dataDir, {
    ...policy,
    db,
    blobStorage: config.blobStorage,
    syncTokenSecret: config.syncTokenSecret,
    syncTokenTtlSeconds: config.syncTokenTtlSeconds,
  });
  const coordinator = new CoordinatorClient(coordinatorNamespace);
  const application = createApiApplication(
    {
      db,
      coordinator,
      policyReader: policy.policyReader,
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

  const purgeWorker = createVaultPurgeWorker(db, coordinator);
  const workers = new BunTasks();
  workers.every(5 * 60_000, "vault purge worker", () => purgeWorker.run());
  workers.every(5 * 60_000, "sharing refresh retry", () => runSharingMaintenance(db, coordinator));

  return {
    fetch: (request: Request) => application.app.fetch(request),
    coordinatorNamespace,
    syncTokenVerifier: application.syncTokenVerifier,
    stopWorkers: () => workers.drain(),
    dispose: async () => {
      await workers.drain();
      await coordinatorNamespace.closeAll();
      client.close();
    },
  };
}

export type BunRuntime = Awaited<ReturnType<typeof createBunRuntime>>;
