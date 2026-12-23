// Freeze selection across comparisons even if product defaults change.
export const benchmarkSelection = {
  getSyncFileRules: () => ({
    includeImages: true,
    includeAudio: true,
    includeVideos: true,
    includePdf: true,
    includeOtherFiles: true,
    excludedFolders: [],
    includedHiddenFolders: [],
    excludedPatterns: [],
  }),
  getVaultConfigSyncRules: () => ({
    enabled: false,
    mainSettings: true,
    appearance: true,
    themesAndSnippets: true,
    hotkeys: true,
    corePluginList: true,
    corePluginData: true,
    communityPluginList: false,
    communityPluginFiles: false,
    communityPluginData: false,
  }),
};
