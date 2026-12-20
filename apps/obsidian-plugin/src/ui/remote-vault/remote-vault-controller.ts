import type { Plugin } from "obsidian";

import { getSynchLocale, type SynchErrorContextKey } from "../../i18n";
import { openExternalUrl } from "../../adapters/external-browser";
import { openCreateRemoteVaultModal } from "./remote-vault-modals";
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
      const input = await openCreateRemoteVaultModal(
        this.deps.plugin.app,
        getLocalVaultName(this.deps.plugin.app),
        organizations,
      );
      if (!input) {
        return;
      }

      await this.deps.remoteVaultManager.createRemoteVault(input);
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
