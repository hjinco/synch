import { normalizeSyncConflictPolicy, type SyncFileRules, type VaultConfigSyncRules } from "@synch/sync-runtime/rules";
import type {
  App,
  SettingDefinition,
  SettingDefinitionItem,
} from "obsidian";

import { getServerDeployment } from "../../config";
import { t } from "../../i18n";
import { confirmSignOut } from "../modals/confirm-modal";
import type { ServerVersionRow } from "./server-version";
import type { SynchSettingsController } from "./controller";
import {
  getPluginUpdateRowContent,
  populateAuthenticationSetting,
  populateDeletedFilesSetting,
  populateFolderRuleRow,
  populateFolderRuleSetting,
  populateImportSetupUriSetting,
  populateIgnorePatternsSetting,
  populatePluginUpdateSetting,
  populateServerModeSetting,
  populateServerUrlSetting,
  populateStorageStatusSetting,
  populateSubscriptionSetting,
  populateSyncConflictsSetting,
  populateSyncDiagnosticsSetting,
  populateInitialSyncBannerSetting,
  populateSyncPausedSetting,
  populateSyncStatusSetting,
  populateVaultConnectSetting,
  addVaultDisconnectButton,
  populateRemoteVaultSetting,
  populateVaultManageSetting,
  populateVersionHistorySetting,
  type ApiBaseUrlSettingOptions,
} from "./sections";
import type {
  ConflictRowSettingControls,
  StorageRowSettingControls,
  SyncRowSettingControls,
} from "./sections";

type BooleanKeys<T> = Extract<
  { [K in keyof T]: T[K] extends boolean ? K : never }[keyof T],
  string
>;

// Control keys bind toggles/dropdowns only; folder-list rules go through
// their own modals, so array-valued rule keys are deliberately excluded.
export type SynchSettingControlKey =
  | "syncIntervalMs"
  | "conflictPolicy"
  | `fileRules.${BooleanKeys<SyncFileRules>}`
  | `vaultConfigSync.${BooleanKeys<VaultConfigSyncRules>}`;

export interface SynchSettingDefinitionsHost {
  app: App;
  serverVersion: ServerVersionRow;
  controller: SynchSettingsController;
  showSelfHostedServerUrl: boolean | null;
  setShowSelfHostedServerUrl(value: boolean): void;
  isRetryingConnection: boolean;
  setRetryingConnection(value: boolean): void;
  requestRefresh(): void;
  setSyncRowControls(controls: SyncRowSettingControls | null): void;
  setStorageRowControls(controls: StorageRowSettingControls | null): void;
  setConflictRowControls(controls: ConflictRowSettingControls | null): void;
}

/**
 * Declarative settings for Obsidian 1.13+.
 *
 * Each definition maps to exactly one setting row and its `render` callback
 * populates the row the framework provides. This keeps every row a direct,
 * framework-tracked child of the settings group, so Obsidian's own layout
 * rules (row dividers, group backgrounds) apply without plugin CSS. Content
 * must never be rendered outside the provided row: after each render pass
 * the framework resets the group's children to the tracked rows, discarding
 * anything else.
 *
 * Keep this cheap: it runs on tab registration (search indexing) and on every
 * update(). Heavy work stays inside render callbacks.
 */
export function buildSynchSettingDefinitions(
  host: SynchSettingDefinitionsHost,
): SettingDefinitionItem<SynchSettingControlKey>[] {
  const { controller } = host;
  const authReadiness = controller.getAuthReadiness();
  if (authReadiness.state === "checking") {
    return [{ name: t("authentication"), desc: t("loading") }];
  }

  const hasAuthenticatedSession = controller.hasAuthenticatedSession();
  const hasConnectedRemoteVault = controller.hasConnectedRemoteVault();
  const apiBaseUrl = controller.getApiBaseUrl();
  const isOfficialCloud =
    getServerDeployment(apiBaseUrl) === "official_cloud";
  const isDeviceLoginInProgress = controller.isDeviceLoginInProgress();
  const serverCompatibility = controller.getServerCompatibilityStatus();
  const syncBlocked = serverCompatibility.state !== "idle" &&
    serverCompatibility.state !== "server_update_recommended";
  const requestRefresh = (): void => host.requestRefresh();

  // Kick off the update check here, not in the update row's render callback:
  // the row does not exist until a check has succeeded, so its render
  // callback cannot run before then. The check is throttled and
  // fire-and-forget, so this stays cheap; its completion triggers
  // refreshUi -> update(), which rebuilds the definitions with the row.
  void controller.ensureCommunityPluginUpdateCheck();

  if (authReadiness.state === "pending_network") {
    return buildPendingNetworkDefinitions(host, apiBaseUrl, isOfficialCloud);
  }

  const definitions: SettingDefinitionItem<SynchSettingControlKey>[] = [
    ...pluginUpdateDefinitions(host),
  ];

  const serverVersion: SettingDefinition<SynchSettingControlKey> = {
    name: t("server.version"),
    render: (setting) => host.serverVersion.render(setting, apiBaseUrl),
  };

  if (!hasAuthenticatedSession) {
    const apiBaseUrlOptions: ApiBaseUrlSettingOptions = {
      canChangeApiBaseUrl: !isDeviceLoginInProgress && !hasConnectedRemoteVault,
      hasConnectedRemoteVault,
      isDeviceLoginInProgress,
      showSelfHostedServerUrl: host.showSelfHostedServerUrl ?? !isOfficialCloud,
      onShowSelfHostedServerUrlChange: (value) => {
        host.setShowSelfHostedServerUrl(value);
        host.requestRefresh();
      },
    };

    definitions.push({
      type: "group",
      heading: t("account"),
      items: [
        {
          name: t("authentication"),
          render: (setting) => {
            populateAuthenticationSetting(
              setting,
              host.app,
              controller,
              isDeviceLoginInProgress,
              requestRefresh,
            );
          },
        },
      ],
    });

    const serverItems: SettingDefinition<SynchSettingControlKey>[] = [
      {
        name: t("server.mode"),
        render: (setting) => {
          populateServerModeSetting(setting, controller, apiBaseUrlOptions);
        },
      },
    ];
    if (apiBaseUrlOptions.showSelfHostedServerUrl) {
      serverItems.push({
        name: t("server.url"),
        render: (setting) => {
          populateServerUrlSetting(setting, controller, apiBaseUrlOptions);
        },
      });
    }
    if (!isOfficialCloud) serverItems.push(serverVersion);
    if (!isDeviceLoginInProgress) {
      serverItems.push({
        name: t("setupUri.import"),
        render: (setting) => {
          populateImportSetupUriSetting(
            setting,
            controller,
            apiBaseUrlOptions.canChangeApiBaseUrl,
          );
        },
      });
    }
    definitions.push({
      type: "group",
      heading: t("server.heading"),
      items: serverItems,
    });
    definitions.push(...diagnosticsDefinitions(host));
    return definitions;
  }

  if (syncBlocked) {
    const compatibilityMessage = serverCompatibility.state === "server_update_required"
      ? t("sync.localEditsPreserved")
      : serverCompatibility.message;
    definitions.push({
      name: t("sync.paused"),
      aliases: hasConnectedRemoteVault ? [t("sync.disconnect"), t("vault.disconnect")] : [],
      render: (setting) => {
        populateSyncPausedSetting(setting, compatibilityMessage);
        if (hasConnectedRemoteVault) {
          void controller.ensureVaultSettings();
          if (serverCompatibility.state === "sync_unavailable") {
            setting.addButton(button => button
              .setButtonText(t("plugin.retryServer"))
              .onClick(() => controller.syncNow()));
          }
          addVaultDisconnectButton(setting, host.app, controller, requestRefresh);
        }
      },
    });
  } else if (!hasConnectedRemoteVault) {
    definitions.push({
      name: t("sync.label"),
      aliases: [t("vault.create"), t("vault.connect")],
      render: (setting) => {
        populateVaultConnectSetting(setting, controller, requestRefresh);
      },
    });
  } else {
    if (controller.isPendingInitialSync()) {
      definitions.push({
        name: "",
        searchable: false,
        render: (setting) => {
          populateInitialSyncBannerSetting(setting);
        },
      });
    }
    definitions.push({
      name: t("sync.label"),
      aliases: [t("sync.start"), t("sync.stop"), t("sync.now")],
      render: (setting) => {
        void controller.ensureVaultSettings();
        host.setSyncRowControls(populateSyncStatusSetting(setting, controller));
      },
    });
    definitions.push({
      name: t("storage.label"),
      render: (setting) => {
        host.setStorageRowControls(
          populateStorageStatusSetting(setting, controller),
        );
      },
    });
  }

  definitions.push({
    name: t("server.heading"),
    aliases: hasConnectedRemoteVault ? [t("setupUri.export")] : [],
    render: (setting) => {
      host.serverVersion.renderSummary(setting, controller.getApiBaseUrl(), !isOfficialCloud);
      if (hasConnectedRemoteVault) {
        setting.addButton((button) =>
          button
            .setButtonText(t("setupUri.export"))
            .onClick(() => controller.openExportDeviceSetup()),
        );
      }
    },
  });

  if (!isOfficialCloud) {
    definitions.push({
      name: t("server.current"),
      desc: t("server.currentSignedInDesc", { url: apiBaseUrl }),
    });
  }

  const organizationRole = controller.getOrganizationRole();
  const showSubscription =
    isOfficialCloud &&
    (hasConnectedRemoteVault
      ? organizationRole === "owner"
      : organizationRole === null || organizationRole === "owner");

  // Onboarding follows the current connection state, including after disconnect.
  if (!hasConnectedRemoteVault) {
    if (showSubscription) {
      definitions.push({
        name: t("subscription.label"),
        render: (setting) => {
          void controller.ensureSubscriptionStatusCheck();
          populateSubscriptionSetting(setting, controller, requestRefresh);
        },
      });
    }
    definitions.push({
      name: t("authentication"),
      aliases: [t("auth.signOut")],
      render: (setting) => {
        populateAuthenticationSetting(
          setting,
          host.app,
          controller,
          isDeviceLoginInProgress,
          requestRefresh,
        );
      },
    });
    definitions.push(...diagnosticsDefinitions(host));
    return definitions;
  }

  definitions.push({
    type: "group",
    heading: t("account"),
    items: [
      {
        name: t("authentication"),
        aliases: [t("auth.signOut")],
        render: (setting) => {
          populateAuthenticationSetting(
            setting,
            host.app,
            controller,
            isDeviceLoginInProgress,
            requestRefresh,
          );
        },
      },
      {
        name: t("vault.remote"),
        aliases: [t("sync.disconnect"), t("vault.disconnect")],
        render: (setting) => {
          populateRemoteVaultSetting(setting, host.app, controller, requestRefresh);
        },
      },
    ],
  });

  if (showSubscription) {
    definitions.push({
      name: t("subscription.label"),
      render: (setting) => {
        void controller.ensureSubscriptionStatusCheck();
        populateSubscriptionSetting(setting, controller, requestRefresh);
      },
    });
  }

  // Older self-hosted servers lack organization discovery but still support
  // vault management. Keep that capability separate from a verified role.
  const legacyVaultManagement =
    !isOfficialCloud && controller.isOrganizationRoleApiUnavailable();
  if (organizationRole === "owner" || organizationRole === "admin" || legacyVaultManagement) {
    definitions.push({
      name: t("vault.manage"),
      desc: t("vault.manageDesc"),
      render: (setting) => {
        // Admins still need the plan status to show the sharing action.
        if (isOfficialCloud && organizationRole === "admin") {
          void controller.ensureSubscriptionStatusCheck();
        }
        populateVaultManageSetting(setting, controller);
      },
    });
  }

  if (hasConnectedRemoteVault) {
    definitions.push(
      {
        name: t("conflict.header"),
        aliases: [t("conflict.openPane")],
        render: (setting) => {
          host.setConflictRowControls(
            populateSyncConflictsSetting(setting, controller),
          );
        },
      },
      {
        name: t("version.header"),
        aliases: [t("vault.openVersionHistory")],
        render: (setting) => {
          populateVersionHistorySetting(setting, controller);
        },
      },
      {
        name: t("deleted.header"),
        aliases: [t("vault.viewDeletedFiles")],
        render: (setting) => {
          populateDeletedFilesSetting(setting, host.app, controller, requestRefresh);
        },
      },
    );
  }

  definitions.push({
    type: "group",
    heading: t("fileSync.header"),
    items: buildFileSyncItems(host),
  });

  if (hasConnectedRemoteVault && !syncBlocked) {
    definitions.push({
      name: t("sync.frequency"),
      desc: t("sync.frequencyDesc"),
      control: {
        type: "dropdown",
        key: "syncIntervalMs",
        options: syncFrequencyOptions(),
      },
    });
    definitions.push({
      name: t("sync.conflictPolicy"),
      desc: t("sync.conflictPolicyDesc"),
      control: {
        type: "dropdown",
        key: "conflictPolicy",
        options: {
          "conflict-copy": t("sync.conflictPolicyCopy"),
          "prefer-remote": t("sync.conflictPolicyRemote"),
        },
      },
    });
  }

  definitions.push(...diagnosticsDefinitions(host));

  return definitions;
}

export function getSynchSettingControlValue(
  controller: SynchSettingsController,
  key: string,
): unknown {
  if (key === "conflictPolicy") {
    return controller.getConflictPolicy();
  }

  if (key === "syncIntervalMs") {
    return String(controller.getSyncIntervalMs());
  }

  if (key.startsWith("fileRules.")) {
    const ruleKey = key.slice("fileRules.".length) as BooleanKeys<SyncFileRules>;
    return controller.getSyncFileRules()[ruleKey];
  }

  if (key.startsWith("vaultConfigSync.")) {
    const ruleKey = key.slice(
      "vaultConfigSync.".length,
    ) as BooleanKeys<VaultConfigSyncRules>;
    return controller.getVaultConfigSyncRules()[ruleKey];
  }

  return undefined;
}

export async function setSynchSettingControlValue(
  controller: SynchSettingsController,
  key: string,
  value: unknown,
): Promise<void> {
  if (key === "conflictPolicy") {
    await controller.setConflictPolicy(normalizeSyncConflictPolicy(value));
    return;
  }

  if (key === "syncIntervalMs") {
    await controller.setSyncIntervalMs(Number(value));
    return;
  }

  if (key.startsWith("fileRules.")) {
    const ruleKey = key.slice("fileRules.".length) as BooleanKeys<SyncFileRules>;
    await controller.updateSyncFileRule(ruleKey, value === true);
    return;
  }

  if (key.startsWith("vaultConfigSync.")) {
    const ruleKey = key.slice(
      "vaultConfigSync.".length,
    ) as BooleanKeys<VaultConfigSyncRules>;
    await controller.updateVaultConfigSyncRule(ruleKey, value === true);
  }
}

function buildFileSyncItems(
  host: SynchSettingDefinitionsHost,
): SettingDefinition<SynchSettingControlKey>[] {
  const { controller } = host;
  const fileRules = controller.getSyncFileRules();
  const vaultConfigRules = controller.getVaultConfigSyncRules();
  const requestRefresh = (): void => host.requestRefresh();

  const items: SettingDefinition<SynchSettingControlKey>[] = [
    fileRuleToggle(t("images"), t("fileSync.imagesDesc"), "includeImages"),
    fileRuleToggle(t("audio"), t("fileSync.audioDesc"), "includeAudio"),
    fileRuleToggle(t("videos"), t("fileSync.videosDesc"), "includeVideos"),
    fileRuleToggle("PDF", t("fileSync.pdfDesc"), "includePdf"),
    fileRuleToggle(
      t("fileSync.other"),
      t("fileSync.otherDesc"),
      "includeOtherFiles",
    ),
  ];

  items.push(
    {
      name: t("ignorePatterns.header"),
      render: (setting) => {
        populateIgnorePatternsSetting(
          setting,
          host.app,
          controller,
          requestRefresh,
          fileRules,
        );
      },
    },
    {
      name: t("excluded.header"),
      render: (setting) => {
        populateFolderRuleSetting(
          setting,
          host.app,
          controller,
          requestRefresh,
          fileRules,
          "excluded",
        );
      },
    },
  );

  for (const folder of fileRules.excludedFolders) {
    items.push({
      name: folder,
      searchable: false,
      render: (setting) => {
        populateFolderRuleRow(
          setting,
          controller,
          requestRefresh,
          fileRules,
          folder,
          "excluded",
        );
      },
    });
  }

  items.push({
    name: t("hiddenFolders.header"),
    render: (setting) => {
      populateFolderRuleSetting(
        setting,
        host.app,
        controller,
        requestRefresh,
        fileRules,
        "hidden",
      );
    },
  });

  for (const folder of fileRules.includedHiddenFolders) {
    items.push({
      name: folder,
      searchable: false,
      render: (setting) => {
        populateFolderRuleRow(
          setting,
          controller,
          requestRefresh,
          fileRules,
          folder,
          "hidden",
        );
      },
    });
  }

  // Description-only hint row; the no-op render keeps the definition from
  // being filtered out (rows need a name, control, action, or render).
  items.push({
    name: "",
    desc: t("fileSync.hint"),
    searchable: false,
    render: () => {},
  });

  items.push({
    name: t("configSync.header"),
    desc: t("configSync.desc"),
    control: {
      type: "toggle",
      key: "vaultConfigSync.enabled",
    },
  });

  if (vaultConfigRules.enabled) {
    items.push(
      vaultConfigToggle(
        t("configSync.mainSettings"),
        t("configSync.mainSettingsDesc"),
        "mainSettings",
      ),
      vaultConfigToggle(
        t("configSync.appearance"),
        t("configSync.appearanceDesc"),
        "appearance",
      ),
      vaultConfigToggle(
        t("configSync.themesAndSnippets"),
        t("configSync.themesAndSnippetsDesc"),
        "themesAndSnippets",
      ),
      vaultConfigToggle(
        t("configSync.hotkeys"),
        t("configSync.hotkeysDesc"),
        "hotkeys",
      ),
      vaultConfigToggle(
        t("configSync.corePluginList"),
        t("configSync.corePluginListDesc"),
        "corePluginList",
      ),
      vaultConfigToggle(
        t("configSync.corePluginData"),
        t("configSync.corePluginDataDesc"),
        "corePluginData",
      ),
      vaultConfigToggle(
        t("configSync.communityPluginList"),
        t("configSync.communityPluginListDesc"),
        "communityPluginList",
      ),
      vaultConfigToggle(
        t("configSync.communityPluginFiles"),
        t("configSync.communityPluginFilesDesc"),
        "communityPluginFiles",
      ),
      vaultConfigToggle(
        t("configSync.communityPluginData"),
        t("configSync.communityPluginDataDesc"),
        "communityPluginData",
      ),
    );
  }

  return items;
}

/**
 * Zero or one definitions: the row exists only while an update is available
 * or required. Absent rows are omitted rather than hidden with a `visible`
 * predicate, because hidden rows keep an element whose divider still shows.
 * The update check that can make the row appear is kicked off in
 * buildSynchSettingDefinitions.
 */
function buildPendingNetworkDefinitions(
  host: SynchSettingDefinitionsHost,
  apiBaseUrl: string,
  isOfficialCloud: boolean,
): SettingDefinitionItem<SynchSettingControlKey>[] {
  const { controller } = host;
  const offlineServerOptions: ApiBaseUrlSettingOptions = {
    canChangeApiBaseUrl: false,
    hasConnectedRemoteVault: false,
    isDeviceLoginInProgress: false,
    showSelfHostedServerUrl: !isOfficialCloud,
    onShowSelfHostedServerUrlChange: () => {},
  };

  const serverItems: SettingDefinition<SynchSettingControlKey>[] = [
    {
      name: t("server.current"),
      aliases: [t("auth.signOut")],
      desc: isOfficialCloud
        ? t("server.currentOfflineCloudDesc")
        : t("server.currentOfflineSelfHostedDesc", { url: apiBaseUrl }),
      render: (setting) => {
        setting.addButton((button) =>
          button.setButtonText(t("auth.signOut")).setDestructive().onClick(async () => {
            if (!(await confirmSignOut(host.app))) return;
            button.setDisabled(true);
            try {
              await controller.signOutDevice();
            } finally {
              host.requestRefresh();
            }
          }),
        );
      },
    },
    {
      name: t("server.mode"),
      render: (setting) => {
        populateServerModeSetting(setting, controller, offlineServerOptions);
      },
    },
  ];

  if (!isOfficialCloud) {
    serverItems.push({
      name: t("server.url"),
      render: (setting) => {
        populateServerUrlSetting(setting, controller, offlineServerOptions);
      },
    });
  }

  return [
    ...pluginUpdateDefinitions(host),
    {
      name: t("network.required"),
      aliases: [t("plugin.retryServer")],
      desc: isOfficialCloud
        ? t("network.requiredDesc")
        : t("network.unreachableDesc", { url: apiBaseUrl }),
      render: (setting) => {
        setting.addButton((button) => {
          button
            .setCta()
            .setButtonText(
              host.isRetryingConnection
                ? t("network.checking")
                : t("plugin.retryServer"),
            )
            .setDisabled(host.isRetryingConnection)
            .onClick(async () => {
              if (host.isRetryingConnection) return;
              host.setRetryingConnection(true);
              button.setDisabled(true).setButtonText(t("network.checking"));
              try {
                await controller.retryConnection();
              } finally {
                host.setRetryingConnection(false);
                host.requestRefresh();
              }
            });
        });
      },
    },
    {
      type: "group",
      heading: t("server.heading"),
      items: serverItems,
    },
    ...diagnosticsDefinitions(host),
  ];
}

function diagnosticsDefinitions(
  host: SynchSettingDefinitionsHost,
): SettingDefinitionItem<SynchSettingControlKey>[] {
  return [
    {
      type: "group",
      heading: t("diagnostics.groupHeading"),
      items: [
        {
          name: t("diagnostics.header"),
          render: (setting) =>
            populateSyncDiagnosticsSetting(setting, host.app, host.controller),
        },
      ],
    },
  ];
}

function pluginUpdateDefinitions(
  host: SynchSettingDefinitionsHost,
): SettingDefinitionItem<SynchSettingControlKey>[] {
  const content = getPluginUpdateRowContent(host.controller);
  if (content === null) {
    return [];
  }
  return [
    {
      name: content.name,
      searchable: false,
      render: (setting) => {
        populatePluginUpdateSetting(setting, host.app, host.controller);
      },
    },
  ];
}

function fileRuleToggle(
  name: string,
  desc: string,
  key: BooleanKeys<SyncFileRules>,
): SettingDefinition<SynchSettingControlKey> {
  return {
    name,
    desc,
    control: {
      type: "toggle",
      key: `fileRules.${key}`,
    },
  };
}

function vaultConfigToggle(
  name: string,
  desc: string,
  key: BooleanKeys<VaultConfigSyncRules>,
): SettingDefinition<SynchSettingControlKey> {
  return {
    name,
    desc,
    control: {
      type: "toggle",
      key: `vaultConfigSync.${key}`,
    },
  };
}

function syncFrequencyOptions(): Record<string, string> {
  return {
    "0": t("sync.frequencyRealtime"),
    "30000": t("sync.frequency30Seconds"),
    "60000": t("sync.frequency1Minute"),
    "180000": t("sync.frequency3Minutes"),
    "300000": t("sync.frequency5Minutes"),
    "600000": t("sync.frequency10Minutes"),
    "900000": t("sync.frequency15Minutes"),
    "1200000": t("sync.frequency20Minutes"),
    "1800000": t("sync.frequency30Minutes"),
  };
}
