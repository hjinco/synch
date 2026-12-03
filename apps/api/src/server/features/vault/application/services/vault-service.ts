import type { SubscriptionPolicyReader } from "../../../subscription/application";
import {
	canAccessVault,
	canManageVault,
} from "../../domain/policy";
import type {
	VaultBootstrapRecord,
	VaultKeyEnvelope,
	VaultKeyWrapperInput,
	VaultKeyWrapperRecord,
	VaultListOptions,
	VaultPurgeResult,
	VaultRecord,
} from "../dto/vault-types";
import { VaultApplicationError } from "../errors/vault-errors";
import type { VaultService } from "../ports/inbound/vault-service";
import type { VaultStore } from "../ports/outbound/vault-store";
import type { VaultPurgeQueue } from "../ports/outbound/vault-purge-queue";

export class VaultApplicationService implements VaultService {
	constructor(
		private readonly store: VaultStore,
		private readonly policyReader: SubscriptionPolicyReader,
		private readonly purgeQueue: VaultPurgeQueue,
		private readonly canCreateInOrganization?: (userId: string, organizationId: string) => Promise<boolean>,
	) {}

	async listVaults(
		userId: string,
		options: VaultListOptions = {},
	): Promise<VaultRecord[]> {
		return await this.store.listVaultsForUser(userId, options);
	}

	async createVault(
		userId: string,
		name: string,
		initialWrapper: VaultKeyWrapperInput,
		selectedOrganizationId?: string,
	): Promise<VaultRecord> {
		const organizationId = selectedOrganizationId ?? await this.store.readDefaultOrganizationIdForUser(userId);
		if (!organizationId) {
			throw new VaultApplicationError("organization_required");
		}

		if (this.canCreateInOrganization && !await this.canCreateInOrganization(userId, organizationId)) throw new VaultApplicationError("forbidden");
		const policy = await this.policyReader.readOrganizationPolicy(organizationId);
		const existingVaultCount =
			await this.store.countVaultsForOrganization(organizationId);
		if (
			policy.limits.syncedVaults > 0 &&
			existingVaultCount >= policy.limits.syncedVaults
		) {
			throw new VaultApplicationError("vault_limit_exceeded", {
				planName: policy.name,
				limit: policy.limits.syncedVaults,
			});
		}

		if (
			await this.store.vaultNameExistsForOrganization(
				organizationId,
				name,
			)
		) {
			throw new VaultApplicationError("vault_name_exists");
		}

		return await this.store.createVaultForUser(
			userId,
			organizationId,
			name,
			initialWrapper,
			policy.limits.syncedVaults,
		);
	}

	async getVaultBootstrap(userId: string, vaultId: string): Promise<VaultBootstrapRecord> {
		const bootstrap = await this.store.readVaultBootstrapForUser(userId, vaultId);
		if (!bootstrap) {
			throw new VaultApplicationError("forbidden");
		}

		return bootstrap;
	}

	async replacePasswordWrapper(
		userId: string,
		vaultId: string,
		envelope: VaultKeyEnvelope,
	): Promise<VaultKeyWrapperRecord> {
		if (!(await this.userCanAccessVault(userId, vaultId))) {
			throw new VaultApplicationError("forbidden");
		}
		const vault = await this.store.readAccessibleVaultForUser(userId, vaultId);
		if (!vault || envelope.keyVersion !== vault.activeKeyVersion || (envelope.version === 2 && (envelope.binding?.userId !== userId || envelope.binding?.vaultId !== vaultId))) throw new VaultApplicationError("forbidden");

		return await this.store.upsertPasswordWrapperForUser(
			userId,
			vaultId,
			envelope,
		);
	}

	async userCanAccessVault(userId: string, vaultId: string): Promise<boolean> {
		const facts = await this.store.readVaultAuthorizationFacts(
			userId,
			vaultId,
		);
		return canAccessVault(facts);
	}

	async getAccessibleVault(userId: string, vaultId: string): Promise<VaultRecord | null> {
		return await this.store.readAccessibleVaultForUser(userId, vaultId);
	}

	async userCanManageVault(userId: string, vaultId: string): Promise<boolean> {
		const facts = await this.store.readVaultAuthorizationFacts(
			userId,
			vaultId,
		);
		return canManageVault(facts);
	}

	async deleteVault(userId: string, vaultId: string): Promise<VaultPurgeResult> {
		if (!(await this.userCanManageVault(userId, vaultId))) {
			throw new VaultApplicationError("forbidden");
		}

		await this.store.markVaultDeletionQueued(vaultId);
		try {
			await this.purgeQueue.enqueueVaultPurge(vaultId);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			await this.store.markVaultDeletionQueueFailed(vaultId, message);
			throw error;
		}

		return { vaultId, deletionStatus: "queued" };
	}

}
