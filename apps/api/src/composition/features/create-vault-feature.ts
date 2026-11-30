import { isOrganizationManager } from "../../sharing/domain/policy";
import { DrizzleSharingStore } from "../../sharing/adapters/drizzle-sharing-store";
import type { AppDb } from "../../db/client";
import type { SubscriptionPolicyReader } from "../../subscription/application";
import type { VaultPurgeMessage } from "../../vault/application";
import { CloudflareVaultPurgeQueue } from "../../vault/adapters/outbound/purge-queue";
import { InlineVaultPurgeQueue } from "../../vault/adapters/outbound/inline-purge-queue";
import {
	CoordinatorPurgeWriter,
	type CoordinatorPurgeTransport,
} from "../../vault/adapters/outbound/coordinator-purge-writer";
import { DrizzleVaultStore } from "../../vault/adapters/outbound/drizzle-vault-store";
import { VaultApplicationService } from "../../vault/application/services/vault-service";
import {
	RunVaultRetentionService,
	VaultPurgeService,
} from "../../vault/application/services/vault-lifecycle-service";

export function createVaultService(config: {
	db: AppDb;
	policyReader: SubscriptionPolicyReader;
	coordinatorPurgeTransport: CoordinatorPurgeTransport;
	vaultPurgeQueue?: Queue<VaultPurgeMessage>;
}) {
	const store = new DrizzleVaultStore(config.db);
	const sharingStore = new DrizzleSharingStore(config.db);
	const purgeQueue = config.vaultPurgeQueue
		? new CloudflareVaultPurgeQueue(config.vaultPurgeQueue)
		: new InlineVaultPurgeQueue(createVaultPurgeService(store, config.coordinatorPurgeTransport));

	return new VaultApplicationService(
		store,
		config.policyReader,
		purgeQueue,
		async (userId, organizationId) => {
			const member = await sharingStore.membership(organizationId, userId);
			return isOrganizationManager(member?.role);
		},
	);
}

export function createVaultPurgeService(store: DrizzleVaultStore, transport: CoordinatorPurgeTransport) {
	return new VaultPurgeService(store, new CoordinatorPurgeWriter(transport));
}

export function createVaultRetentionFeature(config: {
	db: AppDb;
	policyReader: SubscriptionPolicyReader;
	vaultPurgeQueue: Queue<VaultPurgeMessage>;
}) {
	const store = new DrizzleVaultStore(config.db);
	return new RunVaultRetentionService(
		store,
		config.policyReader,
		new CloudflareVaultPurgeQueue(config.vaultPurgeQueue),
	);
}
