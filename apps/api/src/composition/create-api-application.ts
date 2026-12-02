import { createSharingFeature } from "./features/create-sharing-feature";
import { createApp } from "../app";
import type { AuthFeatureConfig } from "../auth/better-auth";
import type { BillingApplicationConfig } from "../billing/application";
import {
	capabilitiesFor,
	isCommunityEdition,
	type DeploymentProfile,
} from "../config/deployment-profile";
import { createSubscriptionService } from "./features/create-subscription-feature";
import { createAuthFeature } from "./features/create-auth-feature";
import { createVaultService } from "./features/create-vault-feature";
import { createBillingFeature } from "./features/create-billing-feature";
import { createSyncAccessFeature } from "./features/create-sync-access-feature";
import { BlobTransferService } from "../sync-blob-transfer/application/services/blob-transfer-service";
import { CoordinatorBlobStagerAdapter } from "../sync-blob-transfer/adapters/outbound/coordinator-blob-stager";
import type { AppDb } from "../db/client";
import type { SubscriptionProductIdsByPlanId } from "../subscription/application";
import {
	CoordinatorProxyRepository,
	type CoordinatorNamespace,
} from "../sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import type { BlobObjectStorage } from "../sync-blob-transfer/application/ports/outbound/blob-object-storage";
import { blobObjectKey } from "../platform/blob/object-key";
import type { VaultPurgeMessage } from "../vault/application";

export type ApiApplicationDependencies = {
	db: AppDb;
	blobStorage: BlobObjectStorage;
	coordinatorNamespace: CoordinatorNamespace;
	vaultPurgeQueue?: Queue<VaultPurgeMessage>;
};

export type ApiApplicationConfig = {
	profile: DeploymentProfile;
	selfHostedVersionHistoryRetentionDays?: number;
	corsOrigin: string;
	auth: Omit<AuthFeatureConfig, "emailVerification">;
	syncTokenSecret: string;
	adminToken?: string;
	syncTokenTtlSeconds?: number;
	productIdsByPlanId: SubscriptionProductIdsByPlanId;
	billing?: Omit<BillingApplicationConfig, "productIdsByPlanId">;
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
	const capabilities = capabilitiesFor(config.profile);
	const coordinatorProxyRepository = new CoordinatorProxyRepository(
		deps.coordinatorNamespace,
	);
	const subscriptions = createSubscriptionService(deps.db, {
		selfHosted: isCommunityEdition(config.profile),
		productIdsByPlanId: config.productIdsByPlanId,
		selfHostedVersionHistoryRetentionDays: config.selfHostedVersionHistoryRetentionDays,
	});
	const vaultService = createVaultService({
		db: deps.db,
		policyReader: subscriptions,
		coordinatorPurgeTransport: coordinatorProxyRepository,
		vaultPurgeQueue: deps.vaultPurgeQueue,
	});
	const billingFeature = createBillingFeature({
		db: deps.db,
		enabled: capabilities.billing === "polar",
		billing: config.billing
			? { ...config.billing, productIdsByPlanId: config.productIdsByPlanId }
			: undefined,
		productIdsByPlanId: config.productIdsByPlanId,
		subscriptionAccessReader: subscriptions,
	});
	const authFeature = createAuthFeature(
		deps.db,
		{
			...config.auth,
			emailVerification: capabilities.emailVerification,
		},
		billingFeature.authPlugin ? [billingFeature.authPlugin] : [],
	);
	const sharingFeature = createSharingFeature({
		db: deps.db,
		policyReader: subscriptions,
		invalidator: coordinatorProxyRepository,
	}, {
		baseURL: config.auth.baseURL,
		billingBaseURL: config.billing?.wwwBaseUrl,
		requireVerifiedEmail:
			capabilities.emailVerification === "required" && !config.auth.devMode,
		allowedEmails: config.auth.allowedEmails,
		email: config.auth.email,
		emailFrom: config.auth.emailFrom,
	});
	const syncAccessFeature = createSyncAccessFeature({
		vaultService,
		accessReader: (userId, vaultId) => sharingFeature.access.require(userId, vaultId),
		accessVerifier: async (claims, token) =>
			coordinatorProxyRepository.authorizeSync(claims.vaultId, token, claims),
		coordinator: coordinatorProxyRepository,
		syncTokenSecret: config.syncTokenSecret,
		syncTokenTtlSeconds: config.syncTokenTtlSeconds,
	});
	const blobTransfer = new BlobTransferService(
		syncAccessFeature.tokenVerifier,
		new CoordinatorBlobStagerAdapter(coordinatorProxyRepository),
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
				coordinatorProxyRepository,
				subscriptionPolicyService: subscriptions,
				billingService: billingFeature.service,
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
