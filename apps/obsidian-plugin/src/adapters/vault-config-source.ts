import {
  shouldSyncVaultConfigFolder,
  shouldSyncVaultConfigPath,
  type VaultConfigSyncRules,
} from "@synch/sync-runtime/rules";
import type { Plugin } from "obsidian";

import type { SyncVaultFile } from "@synch/sync-runtime/vault";
import { scanAdapterFolder } from "./vault-files";

export class ObsidianVaultConfigSource {
  constructor(
    private readonly plugin: Plugin,
    private readonly getVaultConfigSyncRules: () => VaultConfigSyncRules,
  ) {}

  isSyncablePath(path: string): boolean {
    return shouldSyncVaultConfigPath(
      path,
      this.getVaultConfigSyncRules(),
      this.configDir(),
    );
  }

  isSyncableFolder(path: string): boolean {
    return shouldSyncVaultConfigFolder(
      path,
      this.getVaultConfigSyncRules(),
      this.configDir(),
    );
  }

  async listFiles(): Promise<SyncVaultFile[]> {
    const rules = this.getVaultConfigSyncRules();
    if (!rules.enabled) {
      return [];
    }

    const files: SyncVaultFile[] = [];
    await scanAdapterFolder(this.plugin.app.vault.adapter, this.configDir(), {
      includeFolder: path => this.isSyncableFolder(path),
      includeFile: path => this.isSyncablePath(path),
      onFile: file => files.push(file),
    });
    return files;
  }

  private configDir(): string {
    return this.plugin.app.vault.configDir;
  }
}
