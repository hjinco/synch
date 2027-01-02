import type {
  CreateRemoteVaultInput,
  BootstrapRemoteVaultInput,
  RemoteVaultRecord,
  RemoteVaultSessionSummary,
  SharingOrganizationSummary,
} from "@synch/sync-client/remote";

// Minimal port of RemoteVaultManager required by the remote-vault UI flow.
export interface RemoteVaultPort {
  listCreatableOrganizations(): Promise<SharingOrganizationSummary[]>;
  createRemoteVault(
    input: CreateRemoteVaultInput,
    onCreated?: (vaultId: string) => void,
  ): Promise<RemoteVaultSessionSummary>;
  listRemoteVaults(): Promise<RemoteVaultRecord[]>;
  bootstrapRemoteVault(
    input: BootstrapRemoteVaultInput,
    beforeActivate?: () => Promise<void>,
  ): Promise<RemoteVaultSessionSummary>;
  disconnectRemoteVault(options?: { notify?: boolean }): Promise<void>;
}
