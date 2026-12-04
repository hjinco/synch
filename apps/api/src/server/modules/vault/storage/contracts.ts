import type { VaultAuthorizationFacts } from "../policy";
import type {
	VaultBootstrapRecord,
	VaultKeyEnvelope,
	VaultKeyWrapperInput,
	VaultKeyWrapperRecord,
	VaultListOptions,
	VaultRecord,
} from "../types";
import type { InactiveVaultCandidate } from "../retention/types";

export interface VaultStore extends Pick<
	VaultLifecycleStore,
	"markVaultDeletionQueued" | "markVaultDeletionQueueFailed"
> {
	readVaultAuthorizationFacts(userId: string, vaultId: string): Promise<VaultAuthorizationFacts>;
	listVaultsForUser(userId: string, options?: VaultListOptions): Promise<VaultRecord[]>;
	readAccessibleVaultForUser(userId: string, vaultId: string): Promise<VaultRecord | null>;
	readVaultBootstrapForUser(userId: string, vaultId: string): Promise<VaultBootstrapRecord | null>;
	countVaultsForOrganization(organizationId: string): Promise<number>;

	readDefaultOrganizationIdForUser(userId: string): Promise<string | null>;
	vaultNameExistsForOrganization(organizationId: string, name: string): Promise<boolean>;

	createVaultForUser(
		userId: string,
		organizationId: string,
		name: string,
		initialWrapper: VaultKeyWrapperInput,
		maxVaults?: number,
	): Promise<VaultRecord>;
	upsertPasswordWrapperForUser(
		userId: string,
		vaultId: string,
		envelope: VaultKeyEnvelope,
	): Promise<VaultKeyWrapperRecord>;
}

export interface VaultLifecycleStore {
	markVaultDeletionQueued(vaultId: string): Promise<boolean>;
	markVaultDeletionQueueFailed(vaultId: string, message: string): Promise<void>;
	listInactiveVaultCandidates(
		inactiveSince: number,
		afterVaultId: string | null,
		limit: number,
	): Promise<InactiveVaultCandidate[]>;
	markVaultPurgeRunning(vaultId: string): Promise<void>;
	markVaultPurgeFailed(vaultId: string, message: string): Promise<void>;
	hardDeleteVault(vaultId: string): Promise<void>;
}
