import { Hono } from "hono";
import { cors } from "hono/cors";
import metadata from "../../../metadata.json";
import type { SharingService } from "../modules/sharing";
import { registerSharingRoutes } from "../modules/sharing";
import { registerAccountRoutes, type AccountService } from "../modules/account";

import type { AuthHttpHandler, SessionReader } from "../modules/auth";
import { registerAuthPageRoutes, registerAuthRoutes } from "../modules/auth";
import type { AuthProviders } from "../modules/auth/pages/data";
import { registerPluginVersionRoutes } from "../modules/plugin-version";
import { registerRedirectRoutes } from "../modules/redirect";
import type { CoordinatorClient, DownloadBlob, IssueSyncToken, UploadBlob } from "../modules/sync";
import {
  mapBlobTransferApplicationError,
  mapSyncAccessApplicationError,
  registerBlobTransferRoutes,
  registerCoordinatorAdminRoutes,
  registerCoordinatorProxyRoutes,
  registerSyncAccessRoutes,
  type CoordinatorRequestTokenVerifier,
} from "../modules/sync";
import type { VaultService } from "../modules/vault";
import { mapVaultApplicationError, registerVaultRoutes } from "../modules/vault";
import { createRequireTrustedWriteOrigin } from "../platform/http/trusted-write-origin";
import { onError } from "./errors";

export type AppDependencies = {
  account: AccountService;
  clearSessionCookies: (headers: Headers) => Promise<string[]>;
  sharing: SharingService;
  authHttpHandler: AuthHttpHandler;
  sessionReader: SessionReader;
  syncTokenIssuer: IssueSyncToken;
  syncTokenRequestVerifier: CoordinatorRequestTokenVerifier;
  transferVerifier: CoordinatorRequestTokenVerifier;
  uploadBlob: UploadBlob;
  downloadBlob: DownloadBlob;
  coordinatorClient: CoordinatorClient;
  vaultService: VaultService;
  routes?: {
    register(
      app: Hono,
      context: {
        sessionReader: SessionReader;
        requireTrustedWriteOrigin: ReturnType<typeof createRequireTrustedWriteOrigin>;
      },
    ): void;
    mapError(error: unknown): Response | undefined;
  };
};

export type AppConfig = {
  corsOrigin: string;
  authBaseUrl: string;
  authProviders: AuthProviders;
  adminToken?: string;
};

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
      version: metadata.version,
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
  registerAccountRoutes(app, {
    account: deps.account,
    clearSessionCookies: deps.clearSessionCookies,
    sessionReader: deps.sessionReader,
    requireTrustedWriteOrigin,
  });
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
    transferVerifier: deps.transferVerifier,
    coordinatorClient: deps.coordinatorClient,
  });
  registerCoordinatorAdminRoutes(app, {
    coordinatorClient: deps.coordinatorClient,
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
