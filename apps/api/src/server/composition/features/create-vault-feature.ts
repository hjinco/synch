import type { VaultPurgeQueue, InactiveVaultPurgeQueue } from "../../features/vault/application/ports/outbound/vault-purge-queue";
import { isOrganizationManager } from "../../features/sharing/domain/policy";
import { DrizzleSharingStore } from "../../features/sharing/adapters/drizzle-sharing-store";
import type { AppDb } from "../../db/client";
import type { SubscriptionPolicyReader } from "../../features/subscription/application";
import {
	CoordinatorPurgeWriter,
	type CoordinatorPurgeTransport,
} from "../../features/vault/adapters/outbound/coordinator-purge-writer";
import { DrizzleVaultStore } from "../../features/vault/adapters/outbound/drizzle-vault-store";
import { VaultApplicationService } from "../../features/vault/application/services/vault-service";
import {
	RunVaultRetentionService,
	VaultPurgeService,
} from "../../features/vault/application/services/vault-lifecycle-service";

export function createVaultService(config: {
	db: AppDb;
	policyReader: SubscriptionPolicyReader;
	vaultPurgeQueue: VaultPurgeQueue;
}) {
	const store = new DrizzleVaultStore(config.db);
	const sharingStore = new DrizzleSharingStore(config.db);

	return new VaultApplicationService(
		store,
		config.policyReader,
		config.vaultPurgeQueue,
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
	vaultPurgeQueue: InactiveVaultPurgeQueue;
}) {
	const store = new DrizzleVaultStore(config.db);
	return new RunVaultRetentionService(
		store,
		config.policyReader,
		config.vaultPurgeQueue,
	);
}
