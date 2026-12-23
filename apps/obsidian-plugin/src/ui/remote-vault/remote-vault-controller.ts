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
  pauseSyncForInitialSetup: () => Promise<void>;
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

      const organizations = await this.deps.remoteVaultManager.listCreatableOrganizations();
      let creatableOrganizations = organizations;
      if (organizations.some((org) => (org.plan?.limits.syncedVaults ?? 0) > 0)) {
        const remoteVaults = await this.deps.remoteVaultManager.listRemoteVaults();
        const vaultCountByOrganization = new Map<string, number>();
        for (const vault of remoteVaults) {
          vaultCountByOrganization.set(
            vault.organizationId,
            (vaultCountByOrganization.get(vault.organizationId) ?? 0) + 1,
          );
        }
        creatableOrganizations = organizations.filter((org) => {
          const limit = org.plan?.limits.syncedVaults ?? 0;
          return limit <= 0 || (vaultCountByOrganization.get(org.id) ?? 0) < limit;
        });

        if (creatableOrganizations.length === 0) {
          const primaryOrg =
            organizations.find((org) => Boolean(org.billingUrl)) ?? organizations[0];
          const billingUrl = primaryOrg?.billingUrl
            ? localizeBillingUrl(primaryOrg.billingUrl, getSynchLocale())
            : null;
          const message =
            organizations.length === 1 && primaryOrg?.plan
              ? t("vault.limitReachedDesc", {
                  plan: primaryOrg.plan.name,
                  limit: primaryOrg.plan.limits.syncedVaults,
                })
              : t("vault.limitReachedMultiOrgDesc");
          await openVaultLimitModal(this.deps.plugin.app, { message, billingUrl });
          return;
        }
      }

      const input = await openCreateRemoteVaultModal(
        this.deps.plugin.app,
        getLocalVaultName(this.deps.plugin.app),
        creatableOrganizations,
        async (submitted) => {
          await this.deps.remoteVaultManager.createRemoteVault(submitted);
        },
      );
      if (!input) {
        return;
      }

      await this.deps.pauseSyncForInitialSetup();
      await this.deps.initializeSyncStoreForActiveRemoteVault();
    } catch (error) {
      this.deps.notifyError(error, "error.vaultCreation");
    } finally {
      this.vaultSetupInProgress = false;
    }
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
          bootstrap: (input, beforeActivate) =>
            this.deps.remoteVaultManager.bootstrapRemoteVault(input, async () => {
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
        await this.deps.pauseSyncForInitialSetup();
        await this.deps.initializeSyncStoreForActiveRemoteVault();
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

function localizeBillingUrl(billingUrl: string, locale: string): string {
  const url = new URL(billingUrl);
  if (locale !== "en") {
    url.pathname = `/${locale}/billing`;
  }
  return url.toString();
}
