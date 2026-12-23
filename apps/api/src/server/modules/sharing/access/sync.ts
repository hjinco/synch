import { type SubscriptionPolicyReader, organizationSharingPolicy } from "../../subscription";
import type { SharingStore } from "../storage/contracts";
import { SharingError } from "../types";

export type ResolvedVaultAccess = {
  organizationId: string;
  sharedAt: Date | null;
  accessVersion: number;
};

/** Authoritative D1 checks used when issuing a sync token. */
export class SharingAccess {
  constructor(
    private readonly store: Pick<SharingStore, "vault" | "grant" | "membership">,
    private readonly policy: SubscriptionPolicyReader,
  ) {}

  private async isOrganizationSuspended(organizationId: string): Promise<boolean> {
    return !organizationSharingPolicy((await this.policy.readOrganizationPolicy(organizationId)).id)
      .enabled;
  }

  async isSuspended(vaultId: string): Promise<boolean> {
    const vault = await this.store.vault(vaultId);
    if (!vault?.sharedAt) return false;
    return this.isOrganizationSuspended(vault.organizationId);
  }

  async require(userId: string, vaultId: string, resolved?: ResolvedVaultAccess): Promise<number> {
    if (resolved) {
      if (resolved.sharedAt && (await this.isOrganizationSuspended(resolved.organizationId)))
        throw new SharingError(
          403,
          "sharing_suspended",
          "Shared vault sync is paused until the organization renews Sync Plus",
        );
      return resolved.accessVersion;
    }
    const vault = await this.store.vault(vaultId);
    const grant = await this.store.grant(vaultId, userId);
    if (
      !vault ||
      !grant ||
      grant.status !== "active" ||
      !(await this.store.membership(vault.organizationId, userId))
    )
      throw new SharingError(
        403,
        "vault_access_denied",
        "Vault access has been removed or is awaiting key setup",
      );
    if (vault.sharedAt && (await this.isOrganizationSuspended(vault.organizationId)))
      throw new SharingError(
        403,
        "sharing_suspended",
        "Shared vault sync is paused until the organization renews Sync Plus",
      );
    return grant.accessVersion;
  }
}
