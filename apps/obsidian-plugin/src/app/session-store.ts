import type { Plugin } from "obsidian";

import type { StoredRemoteVaultKeySecret } from "@synch/sync-client/remote";
import {
  clearStoredRemoteVaultKeySecret,
  migrateLegacyRemoteVaultKeySecret,
  readStoredRemoteVaultKeySecret,
  writeStoredRemoteVaultKeySecret,
} from "../adapters/remote-vault-device-storage";
import { migrateLegacyAuthSessionToken } from "../adapters/auth-session-storage";

export interface SynchPluginSessionStoreDeps {
  plugin: Plugin;
  refreshUi: () => void;
}

export class SynchPluginSessionStore {
  private storedRemoteVaultKeySecret: StoredRemoteVaultKeySecret | null = null;
  private storedRemoteVaultId: string | null = null;

  constructor(private readonly deps: SynchPluginSessionStoreDeps) {}

  async migrateLegacySecrets(): Promise<void> {
    await migrateLegacyAuthSessionToken(this.deps.plugin);
    await migrateLegacyRemoteVaultKeySecret(this.deps.plugin);
  }

  async loadStoredRemoteVaultKeySecret(): Promise<void> {
    this.storedRemoteVaultKeySecret = await readStoredRemoteVaultKeySecret(this.deps.plugin);
  }

  getStoredRemoteVaultKeySecret(): StoredRemoteVaultKeySecret | null {
    return this.storedRemoteVaultKeySecret;
  }

  async saveStoredRemoteVaultKeySecret(
    vault: StoredRemoteVaultKeySecret | null,
  ): Promise<void> {
    if (vault) {
      await writeStoredRemoteVaultKeySecret(this.deps.plugin, vault);
      this.storedRemoteVaultKeySecret = vault;
    } else {
      this.storedRemoteVaultKeySecret = null;
      await clearStoredRemoteVaultKeySecret(this.deps.plugin);
    }
    this.deps.refreshUi();
  }

  setStoredRemoteVaultId(vaultId: string | null): void {
    this.storedRemoteVaultId = vaultId;
  }

  getStoredRemoteVaultId(): string | null {
    return this.storedRemoteVaultId;
  }
}
