import {
  filterVaultConfigFolders, filterVaultConfigPaths, shouldSyncVaultConfigPath, type VaultConfigSyncRules,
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

  async listFiles(): Promise<SyncVaultFile[]> {
    const rules = this.getVaultConfigSyncRules();
    if (!rules.enabled) {
      return [];
    }

    const files: SyncVaultFile[] = [];
    await scanAdapterFolder(this.plugin.app.vault.adapter, this.configDir(), {
      filterFolders: paths => filterVaultConfigFolders(paths, this.getVaultConfigSyncRules(), this.configDir()),
      filterFiles: paths => filterVaultConfigPaths(paths, this.getVaultConfigSyncRules(), this.configDir()),
      onFile: file => files.push(file),
    });
    return files;
  }

  private configDir(): string {
    return this.plugin.app.vault.configDir;
  }
}
