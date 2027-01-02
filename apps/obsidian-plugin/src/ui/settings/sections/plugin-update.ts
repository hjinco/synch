import type { App, Setting } from "obsidian";

import { openExternalUrl } from "../../../adapters/external-browser";
import { getServerDeployment } from "../../../config";
import { getSynchLocale, t, type SynchLocale } from "../../../i18n";
import type { AppWithSettings } from "../../contracts";
import type { SynchSettingsController } from "../controller";

/** Obsidian's built-in settings tab where plugin updates are installed. */
const COMMUNITY_PLUGINS_TAB_ID = "community-plugins";

export interface PluginUpdateRowContent {
  name: string;
  desc: string;
}

const SERVER_GUIDE_SUFFIXES: Partial<Record<SynchLocale, string>> = {
  ko: "ko",
  ja: "ja",
  de: "de",
  "zh-cn": "zh-CN",
  "zh-tw": "zh-TW",
};

function serverGuideUrl(locale: SynchLocale): string {
  const root = "https://github.com/hjinco/synch/blob/main/docs";
  const suffix = SERVER_GUIDE_SUFFIXES[locale];
  return suffix ? `${root}/i18n/server-upgrade.${suffix}.md` : `${root}/server-upgrade.md`;
}

export function populatePluginUpdateSetting(
  setting: Setting,
  app: App,
  controller: SynchSettingsController,
): void {
  const content = getPluginUpdateRowContent(controller);
  if (content === null) {
    return;
  }

  setting.setName(content.name).setDesc(content.desc);
  const { state } = controller.getServerCompatibilityStatus();
  if (state === "server_update_required" || state === "server_update_recommended") {
    setting.addButton(button => button
      .setButtonText(t("plugin.serverGuide"))
      .onClick(() => openExternalUrl(serverGuideUrl(getSynchLocale()))));
    if (state === "server_update_required" && controller.hasConnectedRemoteVault()) {
      setting.addButton(button => button
        .setButtonText(t("plugin.retryServer"))
        .onClick(() => controller.syncNow()));
    }
    return;
  }
  setting.addButton((button) =>
    button
      .setButtonText(t("plugin.openCommunityPlugins"))
      .setCta()
      .onClick(() => {
        (app as AppWithSettings).setting?.openTabById(COMMUNITY_PLUGINS_TAB_ID);
      }),
  );
}

/**
 * Returns what the plugin-update row should show, or null when the row must
 * not exist at all. Callers omit the row's definition entirely in the null
 * case — hiding it via a `visible` predicate would leave a hidden element
 * whose row divider still renders in the settings tab.
 */
export function getPluginUpdateRowContent(
  controller: SynchSettingsController,
): PluginUpdateRowContent | null {
  const serverCompatibility = controller.getServerCompatibilityStatus();
  if (serverCompatibility.state === "sync_unavailable") return null;
  if (serverCompatibility.state !== "idle") {
    if (serverCompatibility.state !== "update_required" &&
        getServerDeployment(controller.getApiBaseUrl()) !== "self_hosted") return null;
    return {
      name: serverCompatibility.state === "update_required" ? t("plugin.updateRequired") : t("plugin.serverUpdate"),
      desc: serverCompatibility.message,
    };
  }

  const updateStatus = controller.getCommunityPluginUpdateStatus();
  if (updateStatus.state === "update_available") {
    return {
      name: t("plugin.updateAvailable"),
      desc: t("plugin.updateAvailableDesc", {
        version: updateStatus.latestVersion,
      }),
    };
  }

  return null;
}
