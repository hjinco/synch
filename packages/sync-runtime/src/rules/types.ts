export interface SyncFileRules {
  includeImages: boolean;
  includeAudio: boolean;
  includeVideos: boolean;
  includePdf: boolean;
  includeOtherFiles: boolean;
  excludedFolders: string[];
  includedHiddenFolders: string[];
}

export interface VaultConfigSyncRules {
  enabled: boolean;
  mainSettings: boolean;
  appearance: boolean;
  themesAndSnippets: boolean;
  hotkeys: boolean;
  corePluginList: boolean;
  corePluginData: boolean;
  communityPluginList: boolean;
  communityPluginFiles: boolean;
  communityPluginData: boolean;
}

export interface VaultPathPolicyRules {
  fileRules: SyncFileRules;
  vaultConfigRules: VaultConfigSyncRules;
  configDir: string;
}

export type SyncConflictPolicy = "conflict-copy" | "prefer-remote";

export interface PathSelection {
  included: boolean;
  excludedByDevice: boolean;
  managedConfig: boolean;
  acceptRemote: boolean;
  preferRemote: boolean;
}
