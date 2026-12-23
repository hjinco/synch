import type { PurgeJob } from "./purge-jobs";
import type { VaultAuthorizationFacts } from "../policy";
import type {
  AccessibleVaultRecord,
  VaultBootstrapRecord,
  VaultKeyEnvelope,
  VaultKeyWrapperInput,
  VaultKeyWrapperRecord,
  VaultListOptions,
  VaultRecord,
} from "../types";
import type { VaultInactivityNotice, InactiveVaultCandidate } from "../retention/types";

export interface VaultStore extends Pick<VaultLifecycleStore, "beginVaultDeletion"> {
  readVaultAuthorizationFacts(userId: string, vaultId: string): Promise<VaultAuthorizationFacts>;
  listVaultsForUser(userId: string, options?: VaultListOptions): Promise<VaultRecord[]>;
  readAccessibleVaultForUser(
    userId: string,
    vaultId: string,
  ): Promise<AccessibleVaultRecord | null>;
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
  beginVaultDeletion(
    vaultId: string,
    notice?: VaultInactivityNotice,
  ): Promise<{
    job: PurgeJob | undefined;
    status: VaultRecord["purgeStatus"];
  }>;
  listInactiveVaultCandidates(
    inactiveSince: number,
    afterVaultId: string | null,
    limit: number,
  ): Promise<InactiveVaultCandidate[]>;
}
