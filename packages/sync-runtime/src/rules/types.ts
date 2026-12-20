export interface SyncFileRules {
  includeImages: boolean;
  includeAudio: boolean;
  includeVideos: boolean;
  includePdf: boolean;
  includeOtherFiles: boolean;
  excludedFolders: string[];
  includedHiddenFolders: string[];
  excludedPatterns: string[];
  maxFileSizeMb: number | null;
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

export type SyncConflictPolicy = "conflict-copy" | "prefer-remote";
