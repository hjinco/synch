import type { AppDb } from "../db/client";
import { DrizzleSharingStore, isOrganizationManager } from "../modules/sharing";
import type { SubscriptionPolicyReader } from "../modules/subscription";
import type { InactiveVaultPurgeQueue, VaultPurgeQueue } from "../modules/vault";
import {
	CoordinatorPurgeWriter,
	createVaultOperations,
	DrizzleVaultStore,
	InlineVaultPurgeQueue,
	RunVaultRetentionService,
	VaultPurgeService,
	type CoordinatorPurgeTransport,
} from "../modules/vault";

export function createVaultService(config: {
	db: AppDb;
	policyReader: SubscriptionPolicyReader;
	vaultPurgeQueue: VaultPurgeQueue;
}) {
	const store = new DrizzleVaultStore(config.db);
	const sharingStore = new DrizzleSharingStore(config.db);

	return createVaultOperations({
		store,
		policyReader: config.policyReader,
		purgeQueue: config.vaultPurgeQueue,
		canCreateInOrganization: async (userId, organizationId) => {
			const member = await sharingStore.membership(organizationId, userId);
			return isOrganizationManager(member?.role);
		},
	});
}

export function createVaultPurgeService(store: DrizzleVaultStore, transport: CoordinatorPurgeTransport) {
	return new VaultPurgeService(store, new CoordinatorPurgeWriter(transport));
}

export function createVaultRetentionFeature(config: {
	db: AppDb;
	policyReader: SubscriptionPolicyReader;
	vaultPurgeQueue: InactiveVaultPurgeQueue;
}) {
	const store = new DrizzleVaultStore(config.db);
	return new RunVaultRetentionService(
		store,
		config.policyReader,
		config.vaultPurgeQueue,
	);
}

export function inlineVaultPurge(db: AppDb, coordinator: CoordinatorPurgeTransport) {
	return new InlineVaultPurgeQueue(createVaultPurgeService(new DrizzleVaultStore(db), coordinator));
}
