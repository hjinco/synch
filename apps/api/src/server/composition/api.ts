import type { AppDb } from "../db/client";
import { createApp, type AppDependencies } from "../http/app";
import type { AuthFeatureConfig, AuthPlugin } from "../modules/auth";
import type { SubscriptionPolicyReader } from "../modules/subscription";
import type { BlobObjectStorage, CoordinatorClient } from "../modules/sync";
import { BlobTransferService, CoordinatorBlobStagerAdapter } from "../modules/sync";
import type { VaultPurgeQueue } from "../modules/vault";
import { blobObjectKey } from "../platform/blob/object-key";
import { createAuthFeature } from "./features/create-auth-feature";
import { createSharingFeature } from "./features/create-sharing-feature";
import { createSyncAccessFeature } from "./features/create-sync-access-feature";
import { createVaultService } from "./features/create-vault-feature";

export type ApiApplicationDependencies = {
	db: AppDb;
	blobStorage: BlobObjectStorage;
	coordinator: CoordinatorClient;
	policyReader: SubscriptionPolicyReader;
	vaultPurgeQueue: VaultPurgeQueue;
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
	const sharingFeature = createSharingFeature({
		db: deps.db,
		policyReader: deps.policyReader,
		invalidator: coordinator,
	}, {
		baseURL: config.auth.baseURL,
		billingBaseURL: config.billingBaseUrl,
		requireVerifiedEmail:
			config.auth.emailVerification === "required" && !config.auth.devMode,
		allowedEmails: config.auth.allowedEmails,
		email: config.auth.email,
		emailFrom: config.auth.emailFrom,
	});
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
		new CoordinatorBlobStagerAdapter(coordinator),
		deps.blobStorage,
		{ blobObjectKey },
	);
	return {
		flushSharingRefreshes: () => sharingFeature.service.flushRefreshes(),
		app: createApp(
			{
				sharing: sharingFeature.service,
				authHttpHandler: authFeature.authHttpHandler,
				sessionReader: authFeature.sessionReader,
				syncTokenIssuer: syncAccessFeature.tokenIssuer,
				syncTokenRequestVerifier: syncAccessFeature.requestTokenVerifier,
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
