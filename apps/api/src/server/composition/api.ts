import type { AppDb } from "../db/client";
import { createApp, type AppDependencies } from "../http/app";
import type { AuthFeatureConfig, AuthPlugin } from "../modules/auth";
import type { SubscriptionPolicyReader } from "../modules/subscription";
import type { BlobObjectStorage, CoordinatorClient } from "../modules/sync";
import { BlobTransferService, BlobCoordinatorAdapter } from "../modules/sync";
import { blobObjectKey } from "../platform/blob/object-key";
import { createAuthFeature } from "./auth";
import { createAccountService } from "./account";
import { createSharingFeature } from "./sharing";
import { createSyncAccessFeature } from "./sync-access";
import { createVaultService } from "./vault";

export type ApiApplicationDependencies = {
  db: AppDb;
  blobStorage: BlobObjectStorage;
  coordinator: CoordinatorClient;
  policyReader: SubscriptionPolicyReader;
  authPlugins?: AuthPlugin[];
  routes?: AppDependencies["routes"];
};

export type ApiApplicationConfig = {
  corsOrigin: string;
  auth: AuthFeatureConfig;
  syncTokenSecret: string;
  adminToken?: string;
  syncTokenTtlSeconds?: number;
  billingBaseUrl?: string;
};

/**
 * Builds the platform-neutral API service graph. Runtime entrypoints only
 * provide storage, coordinator and background-job adapters plus validated
 * configuration; repository and service wiring stays identical everywhere.
 */
export function createApiApplication(
  deps: ApiApplicationDependencies,
  config: ApiApplicationConfig,
) {
  const { coordinator } = deps;
  const vaultService = createVaultService(deps);
  const authFeature = createAuthFeature(deps.db, config.auth, deps.authPlugins ?? []);
  const sharingFeature = createSharingFeature(
    {
      db: deps.db,
      policyReader: deps.policyReader,
      invalidator: coordinator,
    },
    {
      baseURL: config.auth.baseURL,
      billingBaseURL: config.billingBaseUrl,
      requireVerifiedEmail: config.auth.emailVerification === "required" && !config.auth.devMode,
      allowedEmails: config.auth.allowedEmails,
      email: config.auth.email,
      emailFrom: config.auth.emailFrom,
    },
  );
  const syncAccessFeature = createSyncAccessFeature({
    vaultService,
    accessReader: (userId, vaultId) => sharingFeature.access.require(userId, vaultId),
    accessVerifier: async (claims, token) =>
      coordinator.authorizeSync(claims.vaultId, token, claims),
    coordinator,
    syncTokenSecret: config.syncTokenSecret,
    syncTokenTtlSeconds: config.syncTokenTtlSeconds,
  });
  const blobTransfer = new BlobTransferService(
    syncAccessFeature.tokenVerifier,
    new BlobCoordinatorAdapter(coordinator),
    deps.blobStorage,
    { blobObjectKey },
  );
  return {
    flushSharingRefreshes: () => sharingFeature.service.flushRefreshes(),
    app: createApp(
      {
        sharing: sharingFeature.service,
        account: createAccountService(deps.db, coordinator, config.billingBaseUrl),
        clearSessionCookies: authFeature.clearSessionCookies,
        authHttpHandler: authFeature.authHttpHandler,
        sessionReader: authFeature.sessionReader,
        syncTokenIssuer: syncAccessFeature.tokenIssuer,
        syncTokenRequestVerifier: syncAccessFeature.requestTokenVerifier,
        transferVerifier: syncAccessFeature.transferVerifier,
        uploadBlob: blobTransfer,
        downloadBlob: blobTransfer,
        vaultService,
        coordinatorClient: coordinator,
        routes: deps.routes,
      },
      {
        corsOrigin: config.corsOrigin,
        authBaseUrl: config.auth.baseURL,
        authProviders: authFeature.providers,
        adminToken: config.adminToken,
      },
    ),
    syncTokenVerifier: syncAccessFeature.tokenVerifier,
  };
}
