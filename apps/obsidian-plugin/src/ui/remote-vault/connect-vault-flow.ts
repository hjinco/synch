import type {
  BootstrapRemoteVaultInput,
  RemoteVaultRecord,
  SharingManager,
  SharingVault,
} from "@synch/sync-client/remote";
import { OrganizationApiUnavailableError } from "@synch/sync-client/remote";
import { t } from "../../i18n";

export interface VaultAccessContext {
  manager: SharingManager;
  isCurrentAccount(): boolean;
}

export interface ConnectableVault {
  vault: SharingVault;
  organizationName: string;
  sharingEnabled: boolean;
  hasOtherAdmin: boolean;
}

export interface ConnectVaultFlowDeps extends VaultAccessContext {
  listLegacyVaults(): Promise<RemoteVaultRecord[]>;
  hasExistingFiles(): Promise<boolean>;
  bootstrap(
    input: BootstrapRemoteVaultInput,
    beforeActivate: () => Promise<void>,
  ): Promise<unknown>;
}

/** One connection attempt is bound to the account that opened the picker. */
export class ConnectVaultFlow {
  constructor(private readonly deps: ConnectVaultFlowDeps) {}

  assertCurrentAccount(): void {
    if (!this.deps.isCurrentAccount()) throw new Error(t("sharing.accountChanged"));
  }

  async list(): Promise<ConnectableVault[]> {
    this.assertCurrentAccount();
    let organizations;
    try {
      organizations = await this.deps.manager.client.organizations();
    } catch (error) {
      if (!(error instanceof OrganizationApiUnavailableError)) throw error;
      this.assertCurrentAccount();
      const vaults = await this.deps.listLegacyVaults();
      this.assertCurrentAccount();
      // Older servers lack sharing information, so hide enrollment controls.
      return vaults.map((vault) => ({
        vault: {
          id: vault.id,
          name: vault.name,
          personal: true,
          shared: false,
          canManage: false,
          status: "active",
          members: [],
        },
        organizationName: "",
        sharingEnabled: false,
        hasOtherAdmin: false,
      }));
    }
    this.assertCurrentAccount();
    return organizations.flatMap((organization) =>
      organization.vaults
        .filter((vault) => vault.status === "active" || vault.status === "pending_key")
        .map((vault) => ({
          vault,
          organizationName: organization.role === "owner" ? "" : organization.name,
          sharingEnabled: organization.sharing.enabled,
          hasOtherAdmin: (vault.members ?? []).some(
            (member) =>
              member.userId !== this.deps.manager.userId &&
              member.canManage &&
              member.status === "active",
          ),
        })),
    );
  }

  async blockingReason(item: ConnectableVault): Promise<string | null> {
    if (item.vault.shared && !item.sharingEnabled) return t("sharing.suspended");
    // A vault creator owns its grant, including in an organization they joined.
    // Invited admins and members must both start with an empty local vault.
    if (!item.vault.personal && (await this.deps.hasExistingFiles())) {
      return t("vault.invitedNeedsEmpty");
    }
    return null;
  }

  async needsMergeWarning(item: ConnectableVault): Promise<boolean> {
    if (!item.vault.personal) return false;
    return await this.deps.hasExistingFiles();
  }

  async localRequest(vaultId: string) {
    this.assertCurrentAccount();
    const request = await this.deps.manager.localRequest(vaultId);
    this.assertCurrentAccount();
    return request?.purpose === "enrollment" ? request : null;
  }

  async verificationCode(vaultId: string): Promise<string> {
    this.assertCurrentAccount();
    const code = await this.deps.manager.recipientVerificationCode(vaultId);
    this.assertCurrentAccount();
    return code;
  }

  async request(vaultId: string, restart = false): Promise<void> {
    const item = await this.requireAvailable(vaultId);
    if (!item.sharingEnabled) throw new Error(t("sharing.suspended"));
    if (item.vault.status !== "pending_key") throw new Error(t("vault.remoteAccessUnavailable"));
    if (restart) await this.deps.manager.restart(vaultId);
    else await this.deps.manager.begin(vaultId);
    this.assertCurrentAccount();
  }

  async connect(vaultId: string, password: string, confirmPassword?: string): Promise<void> {
    let item = await this.requireAvailable(vaultId);
    if (item.vault.status === "pending_key" && confirmPassword !== undefined) {
      this.assertCurrentAccount();
      await this.deps.manager.receive(vaultId, password, confirmPassword);
      item = await this.requireAvailable(vaultId);
    }
    if (item.vault.status !== "active") throw new Error(t("sharing.waiting"));
    this.assertCurrentAccount();
    await this.deps.bootstrap({ vaultId, password }, () => this.assertAvailable(item));
  }

  private async requireAvailable(vaultId: string): Promise<ConnectableVault> {
    const item = (await this.list()).find((entry) => entry.vault.id === vaultId);
    if (!item) throw new Error(t("vault.remoteAccessUnavailable"));
    await this.assertAvailable(item);
    return item;
  }

  private async assertAvailable(item: ConnectableVault): Promise<void> {
    const blocked = await this.blockingReason(item);
    if (blocked) throw new Error(blocked);
    this.assertCurrentAccount();
  }
}
