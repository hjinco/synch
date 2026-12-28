import type { SharingOrganizationSummary } from "@synch/sync-client/remote";
import { buildBillingWebPageUrl } from "../../app/billing-web-url";
import { getServerDeployment } from "../../config";
import type { Plugin } from "obsidian";

import { getSynchLocale, t, type SynchErrorContextKey } from "../../i18n";
import { openExternalUrl } from "../../adapters/external-browser";
import { openCreateRemoteVaultModal, openVaultLimitModal } from "./remote-vault-modals";
import { hasExistingVaultFiles } from "../../adapters/local-vault-content";
import { ConnectVaultFlow, type VaultAccessContext } from "./connect-vault-flow";
import { openConnectVaultModal } from "./connect-vault-modal";
import type { RemoteVaultPort } from "./ports";

// Minimal port of SyncController required by the remote-vault flow.
export interface RemoteVaultSyncPort {
  detachLocalVaultFromServer(): Promise<void>;
}

export interface SynchRemoteVaultControllerDeps {
  plugin: Plugin;
  remoteVaultManager: RemoteVaultPort;
  syncController: RemoteVaultSyncPort;
  clearSyncTokenState: () => void;
  getApiBaseUrl: () => string;
  getStoredRemoteVaultId: () => string | null;
  createVaultAccessContext: () => Promise<VaultAccessContext>;
  hasConnectedRemoteVault: () => boolean;
  initializeSyncStoreForActiveRemoteVault: () => Promise<void>;
  ensureAutoSyncState: () => Promise<void>;
  resetSyncConnection: () => Promise<void>;
  notifyError: (error: unknown, contextKey: SynchErrorContextKey) => void;
}

function getLocalVaultName(app: Plugin["app"]): string {
  const vault = app.vault as { getName?: () => string } | undefined;
  return vault?.getName?.().trim() ?? "";
}

export class SynchRemoteVaultController {
  private vaultSetupInProgress = false;

  constructor(private readonly deps: SynchRemoteVaultControllerDeps) {}

  async createRemoteVaultFromPrompt(): Promise<void> {
    if (this.vaultSetupInProgress) return;
    this.vaultSetupInProgress = true;
    try {
      if (this.deps.hasConnectedRemoteVault()) {
        throw new Error("Disconnect the current vault before creating another one.");
      }

      const organizations = await this.availableOrganizations();
      if (!organizations) return;

      const input = await openCreateRemoteVaultModal(
        this.deps.plugin.app,
        getLocalVaultName(this.deps.plugin.app),
        organizations,
        async (submitted) => {
          await this.deps.remoteVaultManager.createRemoteVault(submitted);
        },
      );
      if (!input) {
        return;
      }

      await this.deps.initializeSyncStoreForActiveRemoteVault();
      await this.deps.ensureAutoSyncState();
    } catch (error) {
      this.deps.notifyError(error, "error.vaultCreation");
    } finally {
      this.vaultSetupInProgress = false;
    }
  }

  private async availableOrganizations(): Promise<SharingOrganizationSummary[] | null> {
    const { remoteVaultManager, plugin } = this.deps;
    const organizations = await remoteVaultManager.listCreatableOrganizations();
    // Older servers can create vaults without organization or plan metadata.
    if (!organizations.some((org) => (org.plan?.limits.syncedVaults ?? 0) > 0)) {
      return organizations;
    }

    const counts = new Map<string, number>();
    for (const { organizationId } of await remoteVaultManager.listRemoteVaults()) {
      counts.set(organizationId, (counts.get(organizationId) ?? 0) + 1);
    }
    const available = organizations.filter((org) => {
      const limit = org.plan?.limits.syncedVaults ?? 0;
      return limit <= 0 || (counts.get(org.id) ?? 0) < limit;
    });
    if (available.length) return available;

    const plan = organizations.length === 1 ? organizations[0]?.plan : undefined;
    const billingOrg = organizations.find((org) => org.billingUrl);
    const apiBaseUrl = this.deps.getApiBaseUrl();
    await openVaultLimitModal(plugin.app, {
      message: plan
        ? t("vault.limitReachedDesc", { plan: plan.name, limit: plan.limits.syncedVaults })
        : t("vault.limitReachedMultiOrgDesc"),
      billingUrl: billingOrg && getServerDeployment(apiBaseUrl) === "official_cloud"
        ? buildBillingWebPageUrl(apiBaseUrl, "billing", getSynchLocale(), billingOrg.id)
        : null,
    });
    return null;
  }

  async connectRemoteVaultFromPrompt(): Promise<void> {
    if (this.vaultSetupInProgress) return;
    this.vaultSetupInProgress = true;
    let shouldCreateVault = false;
    try {
      if (this.deps.hasConnectedRemoteVault()) {
        throw new Error("Disconnect the current vault before connecting another one.");
      }

      const context = await this.deps.createVaultAccessContext();
      const connected = await openConnectVaultModal(
        this.deps.plugin.app,
        new ConnectVaultFlow({
          ...context,
          listLegacyVaults: () => this.deps.remoteVaultManager.listRemoteVaults(),
          hasExistingFiles: () => hasExistingVaultFiles(this.deps.plugin.app),
          bootstrap: (input, beforeActivate) => this.deps.remoteVaultManager.bootstrapRemoteVault(input, async () => {
            if (this.deps.hasConnectedRemoteVault()) {
              throw new Error("Disconnect the current vault before connecting another one.");
            }
            await beforeActivate();
          }),
        }),
        this.deps.getStoredRemoteVaultId(),
        () => {
          shouldCreateVault = true;
        },
      );
      if (connected) {
        await this.deps.initializeSyncStoreForActiveRemoteVault();
        await this.deps.ensureAutoSyncState();
      }
    } catch (error) {
      this.deps.notifyError(error, "error.vaultConnection");
    } finally {
      this.vaultSetupInProgress = false;
    }

    if (shouldCreateVault) {
      await this.createRemoteVaultFromPrompt();
    }
  }

  openRemoteVaultManagementPage(): void {
    const url = new URL("/vaults", this.deps.getApiBaseUrl());
    url.searchParams.set("lang", getSynchLocale());
    openExternalUrl(url.toString());
  }

  async disconnectRemoteVault(): Promise<void> {
    try {
      try {
        await this.deps.syncController.detachLocalVaultFromServer();
      } catch {
        // Local disconnect should continue when the server cannot be reached.
      }
      await this.deps.remoteVaultManager.disconnectRemoteVault();
    } catch (error) {
      this.deps.notifyError(error, "error.vaultDisconnect");
    } finally {
      this.deps.clearSyncTokenState();
      await this.deps.resetSyncConnection();
    }
  }
}
