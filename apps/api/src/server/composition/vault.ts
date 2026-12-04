import type { AppDb } from "../db/client";
import { createSharingStore, isOrganizationManager } from "../modules/sharing";
import type { SubscriptionPolicyReader } from "../modules/subscription";
import type { InactiveVaultPurgeQueue, VaultPurgeQueue } from "../modules/vault";
import {
	CoordinatorPurgeWriter,
	createVaultOperations,
	createVaultStore,
	InlineVaultPurgeQueue,
	RunVaultRetentionService,
	VaultPurgeService,
	type CoordinatorPurgeTransport,
	type PurgeStore,
} from "../modules/vault";

export function createVaultService(config: {
	db: AppDb;
	policyReader: SubscriptionPolicyReader;
	vaultPurgeQueue: VaultPurgeQueue;
}) {
	const store = createVaultStore(config.db);
	const sharingStore = createSharingStore(config.db);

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

export function createVaultPurgeService(store: PurgeStore, transport: CoordinatorPurgeTransport) {
	return new VaultPurgeService(store, new CoordinatorPurgeWriter(transport));
}

export function createVaultRetentionFeature(config: {
	db: AppDb;
	policyReader: SubscriptionPolicyReader;
	vaultPurgeQueue: InactiveVaultPurgeQueue;
}) {
	const store = createVaultStore(config.db);
	return new RunVaultRetentionService(
		store,
		config.policyReader,
		config.vaultPurgeQueue,
	);
}

export function inlineVaultPurge(db: AppDb, coordinator: CoordinatorPurgeTransport) {
	return new InlineVaultPurgeQueue(createVaultPurgeService(createVaultStore(db), coordinator));
}
