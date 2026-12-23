import type { Setting as ObsidianSetting, SettingGroup, SettingDefinitionItem } from "obsidian";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "bun:test";

import * as browser from "../../adapters/external-browser";
import { t } from "../../i18n";
import {
  Setting,
  buttonTexts,
  findButton,
  findLatestButton,
  getButtonComponents,
  getNotices,
  getProgressBarComponents,
  getSettingDescriptions,
  getSettingNames,
  getSettings,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
  setLanguage,
  setRequestUrlMock,
} from "../../test-stubs/obsidian";
import type { AppWithSettings } from "../contracts";

import {
  createSettingsTab,
  openSettingsTab,
  openConnectedSettingsTab,
  createConnectedSettingsTab,
} from "./__tests__/settings-tab-helpers";

describe("SynchSettingTab", () => {
  beforeEach(resetObsidianMocks);

  it("offers to reopen or cancel the sign-in page while device login is in progress", async () => {
    let isDeviceLoginInProgress = true;
    const cancelDeviceLogin = vi.fn(() => {
      isDeviceLoginInProgress = false;
    });
    openSettingsTab({ isDeviceLoginInProgress: () => isDeviceLoginInProgress, cancelDeviceLogin });

    expect(buttonTexts()).toEqual([t("auth.openSignInAgain"), t("cancel"), t("diagnostics.open")]);

    await getButtonComponents()[1]?.click();

    expect(cancelDeviceLogin).toHaveBeenCalledTimes(1);
    expect(buttonTexts()).toContain(t("auth.signInOnThisDevice"));
    expect(buttonTexts()).toContain(t("setupUri.import"));
  });

  it("shows the idle sign-in action above server settings and persistent diagnostics when signed out", () => {
    openSettingsTab({ hasAuthenticatedSession: () => false, isDeviceLoginInProgress: () => false });

    expect(getSettingNames()).toEqual([
      t("account"),
      t("authentication"),
      t("server.heading"),
      t("server.mode"),
      t("setupUri.import"),
      t("diagnostics.groupHeading"),
      t("diagnostics.header"),
    ]);
    expect(buttonTexts()).toEqual([
      t("auth.signInOnThisDevice"),
      t("setupUri.import"),
      t("diagnostics.open"),
    ]);
    expect(getButtonComponents()[0]?.disabled).toBe(false);
    expect(getToggleComponents()[0]?.value).toBe(false);
    expect(getProgressBarComponents()).toEqual([]);
  });

  it("shows offline retry, server recovery, and diagnostics when stored sign-in needs online verification", async () => {
    const retryDeferred = Promise.withResolvers<void>();
    let readiness:
      | { state: "pending_network"; token: string }
      | { state: "verified"; token: string } = {
      state: "pending_network",
      token: "stored-token",
    };
    const retryConnection = vi.fn(async () => {
      await retryDeferred.promise;
      readiness = { state: "verified", token: "stored-token" };
    });

    openSettingsTab({
      getAuthReadiness: () => readiness,
      getAuthStatusLabel: () => t("network.requiredDesc"),
      hasAuthenticatedSession: () => readiness.state === "verified",
      retryConnection,
    });

    expect(getSettingNames()).toEqual([
      t("network.required"),
      t("server.heading"),
      t("server.current"),
      t("server.mode"),
      t("diagnostics.groupHeading"),
      t("diagnostics.header"),
    ]);
    expect(getSettingDescriptions()).toContain(t("network.requiredDesc"));
    expect(buttonTexts()).toEqual([
      t("plugin.retryServer"),
      t("auth.signOut"),
      t("diagnostics.open"),
    ]);

    const retryButton = findButton(t("plugin.retryServer"));
    expect(retryButton?.disabled).toBe(false);

    const firstClick = retryButton?.click();
    expect(retryConnection).toHaveBeenCalledTimes(1);
    expect(retryButton?.disabled).toBe(true);
    expect(retryButton?.text).toBe(t("network.checking"));

    // Duplicate click while check is running is ignored.
    await retryButton?.click();
    expect(retryConnection).toHaveBeenCalledTimes(1);

    const beforeRefreshCount = getSettingNames().length;
    retryDeferred.resolve();
    await firstClick;

    const refreshedNames = getSettingNames().slice(beforeRefreshCount);
    expect(refreshedNames).not.toContain(t("network.required"));
    expect(refreshedNames).toContain(t("sync.label"));
  });

  it("lets self-hosted users in pending_network view their server URL, sign out locally, and unlock server URL controls", async () => {
    let readiness: { state: "pending_network"; token: string } | { state: "anonymous" } = {
      state: "pending_network",
      token: "stored-token",
    };
    let hasConnectedRemoteVault = true;
    const signOutDevice = vi.fn(async () => {
      readiness = { state: "anonymous" };
      hasConnectedRemoteVault = false;
    });
    const updateApiBaseUrl = vi.fn(async () => {});

    openSettingsTab({
      getAuthReadiness: () => readiness,
      getApiBaseUrl: () => "https://sync.example.com",
      hasAuthenticatedSession: () => false,
      hasConnectedRemoteVault: () => hasConnectedRemoteVault,
      signOutDevice,
      updateApiBaseUrl,
    });

    expect(getSettingNames()).toEqual([
      t("network.required"),
      t("server.heading"),
      t("server.current"),
      t("server.mode"),
      t("server.url"),
      t("diagnostics.groupHeading"),
      t("diagnostics.header"),
    ]);
    expect(getSettingDescriptions()).toContain(
      t("network.unreachableDesc", { url: "https://sync.example.com" }),
    );
    expect(getSettingDescriptions()).toContain(
      t("server.currentOfflineSelfHostedDesc", { url: "https://sync.example.com" }),
    );
    expect(getToggleComponents()[0]?.value).toBe(true);
    expect(getToggleComponents()[0]?.disabled).toBe(true);
    expect(getTextComponents()[0]?.value).toBe("https://sync.example.com");
    expect(getTextComponents()[0]?.disabled).toBe(true);
    expect(findButton(t("save"))?.disabled).toBe(true);

    const beforeSignOutCount = getSettingNames().length;
    const signOutClick = findButton(t("auth.signOut"))?.click();
    await findLatestButton(t("auth.signOut"))?.click();
    await signOutClick;

    expect(signOutDevice).toHaveBeenCalledTimes(1);
    const afterSignOutNames = getSettingNames().slice(beforeSignOutCount);
    expect(afterSignOutNames).not.toContain(t("network.required"));
    expect(afterSignOutNames).toContain(t("account"));
    expect(afterSignOutNames).toContain(t("server.url"));
    expect(getToggleComponents().at(-1)?.disabled).toBe(false);
    const unlockedUrlInput = getTextComponents().at(-1);
    expect(unlockedUrlInput?.disabled).toBe(false);
    const unlockedSaveButton = getButtonComponents()
      .filter((button) => button.text === t("save"))
      .at(-1);
    expect(unlockedSaveButton?.disabled).toBe(false);

    await unlockedUrlInput?.change("https://new.sync.example.com");
    await unlockedSaveButton?.click();
    expect(updateApiBaseUrl).toHaveBeenCalledWith("https://new.sync.example.com");
  });

  it("shows sync diagnostics when signed in without a connected remote vault", () => {
    openSettingsTab({
      hasAuthenticatedSession: () => true,
      hasConnectedRemoteVault: () => false,
    });

    expect(getSettingNames()).toContain(t("diagnostics.header"));
    expect(buttonTexts()).toContain(t("diagnostics.open"));
  });

  it("shows a first-row update notice that opens Community plugins when an update is available", async () => {
    const ensureCommunityPluginUpdateCheck = vi.fn(async () => {});
    const tab = createSettingsTab({
      ensureCommunityPluginUpdateCheck,
      getCommunityPluginUpdateStatus: () => ({
        state: "update_available",
        currentVersion: "0.0.1",
        latestVersion: "0.0.2",
      }),
    });
    const openedSettingTabs: string[] = [];
    (tab.app as AppWithSettings).setting = {
      open: () => {},
      openTabById: (id) => {
        openedSettingTabs.push(id);
      },
    };

    tab.open();

    expect(ensureCommunityPluginUpdateCheck).toHaveBeenCalledTimes(1);
    expect(getSettingNames()[0]).toBe(t("plugin.updateAvailable"));
    expect(getSettingDescriptions()).toContain(
      t("plugin.updateAvailableDesc", { version: "0.0.2" }),
    );

    const updateButton = getButtonComponents()[0];
    expect(updateButton?.text).toBe(t("plugin.openCommunityPlugins"));
    await updateButton?.click();
    expect(openedSettingTabs).toEqual(["community-plugins"]);
  });

  it("shows required plugin updates as a sync blocker", () => {
    openConnectedSettingsTab({
      getServerCompatibilityStatus: () => ({
        state: "update_required",
        currentVersion: "0.0.1",
        message: "Update Synch before syncing.",
      }),
    });

    expect(getSettingNames()).toContain(t("plugin.updateRequired"));
    expect(getSettingNames()).toContain(t("sync.paused"));
    expect(getSettingDescriptions()).toContain("Update Synch before syncing.");
    expect(buttonTexts()).toContain(t("plugin.openCommunityPlugins"));
    expect(buttonTexts()).not.toContain(t("sync.start"));
  });

  it.each([
    ["fr", "server-upgrade.md"],
    ["ko-KR", "i18n/server-upgrade.ko.md"],
    ["ja", "i18n/server-upgrade.ja.md"],
    ["de", "i18n/server-upgrade.de.md"],
    ["zh-CN", "i18n/server-upgrade.zh-CN.md"],
    ["zh-Hant", "i18n/server-upgrade.zh-TW.md"],
  ])("links to the server guide for %s without disabling sync", async (locale, path) => {
    setLanguage(locale);
    const open = vi.spyOn(browser, "openExternalUrl").mockImplementation(() => {});
    onTestFinished(() => {
      open.mockRestore();
    });
    const deadline = "2027-01-15";
    const message = t("plugin.serverUpdateRecommended", { deadline });
    openConnectedSettingsTab({
      getApiBaseUrl: () => "https://sync.example.org",
      getServerCompatibilityStatus: () => ({
        state: "server_update_recommended",
        currentVersion: "1.0.0",
        message,
      }),
    });
    expect(getSettingDescriptions()).toContain(message);
    expect(message).toContain(deadline);
    for (const notice of [message, t("plugin.serverUpdateRequired")]) {
      expect(notice).toMatch(/latest version|최신 버전|最新版|neueste Version/);
      expect(notice).not.toMatch(/\bv[23]\b|CLI|plugin|플러그인|\d{4}\.\d{2}\.\d{2}/i);
    }
    expect(buttonTexts()).toContain(t("sync.stop"));
    expect(buttonTexts()).not.toContain(t("plugin.retryServer"));
    expect(buttonTexts()).not.toContain(t("plugin.openCommunityPlugins"));
    await findButton(t("plugin.serverGuide"))?.click();
    expect(open).toHaveBeenCalledWith(`https://github.com/hjinco/synch/blob/main/docs/${path}`);
  });

  it("offers a retry without server or plugin update instructions when Cloud is unavailable", async () => {
    const syncNow = vi.fn(async () => {});
    openConnectedSettingsTab({
      syncNow,
      getApiBaseUrl: () => "https://api.synch.run",
      getServerCompatibilityStatus: () => ({
        state: "sync_unavailable",
        currentVersion: "1.0.0",
        message: t("sync.unavailable"),
      }),
    });
    expect(getSettingNames()).toContain(t("sync.paused"));
    expect(getSettingDescriptions()).toContain(t("sync.unavailable"));
    expect(getSettingNames()).not.toContain(t("plugin.serverUpdate"));
    expect(buttonTexts()).not.toContain(t("plugin.serverGuide"));
    expect(buttonTexts()).not.toContain(t("plugin.openCommunityPlugins"));
    await findButton(t("plugin.retryServer"))?.click();
    expect(syncNow).toHaveBeenCalledOnce();
  });

  it("shows server update instructions without a Community plugins button", async () => {
    const syncNow = vi.fn(async () => {});
    const message = t("plugin.serverUpdateRequired");
    openConnectedSettingsTab({
      syncNow,
      getApiBaseUrl: () => "https://sync.example.org",
      getServerCompatibilityStatus: () => ({
        state: "server_update_required",
        currentVersion: "0.7.0",
        message,
      }),
    });
    expect(getSettingDescriptions()).toContain(message);
    expect(getSettingDescriptions()).toContain(t("sync.localEditsPreserved"));
    expect(buttonTexts()).toContain(t("plugin.serverGuide"));
    await findButton(t("plugin.retryServer"))?.click();
    expect(syncNow).toHaveBeenCalledOnce();
    expect(buttonTexts()).not.toContain(t("plugin.openCommunityPlugins"));
    expect(buttonTexts()).not.toContain(t("sync.start"));
  });

  it("hides plugin update status from settings when no update is available", () => {
    const currentVersion = "0.0.1";
    for (const status of [
      { state: "checking", currentVersion },
      { state: "up_to_date", currentVersion, latestVersion: currentVersion },
      { state: "failed", currentVersion, error: "offline" },
    ] as const) {
      resetObsidianMocks();
      openSettingsTab({ getCommunityPluginUpdateStatus: () => status });
      expect(getSettingNames()).not.toContain(t("plugin.updateAvailable"));
    }
    expect(getButtonComponents()[0]?.text).toBe(t("auth.signInOnThisDevice"));
  });

  // The update row does not exist until a check has succeeded, so the check
  // must not depend on that row being rendered.
  it("kicks off the plugin update check while the update row is absent", () => {
    const ensureCommunityPluginUpdateCheck = vi.fn(async () => {});
    openSettingsTab({
      ensureCommunityPluginUpdateCheck,
      getCommunityPluginUpdateStatus: () => ({ state: "idle", currentVersion: "0.0.1" }),
    });

    expect(getSettingNames()).not.toContain(t("plugin.updateAvailable"));
    expect(ensureCommunityPluginUpdateCheck).toHaveBeenCalledTimes(1);
  });

  it("shows an editable self-hosted server URL before sign-in when already configured", async () => {
    const updateApiBaseUrl = vi.fn(async () => {});
    openSettingsTab({ getApiBaseUrl: () => "https://api.synch.test", updateApiBaseUrl });

    expect(getToggleComponents()[0]?.value).toBe(true);
    const apiBaseUrlInput = getTextComponents()[0];
    const serverUrlSetting = getSettings().find((s) => s.nameEl.text === t("server.url"))!;
    expect(apiBaseUrlInput?.value).toBe("https://api.synch.test");
    expect(apiBaseUrlInput?.disabled).toBe(false);
    expect(apiBaseUrlInput?.inputEl.getAttribute("aria-labelledby")).toBe(
      serverUrlSetting.nameEl.id,
    );
    expect(apiBaseUrlInput?.inputEl.getAttribute("aria-describedby")).toBe(
      serverUrlSetting.descEl.id,
    );

    const saveButton = getButtonComponents()[1];
    expect(saveButton?.text).toBe(t("save"));
    expect(saveButton?.disabled).toBe(false);

    await apiBaseUrlInput?.change("https://custom.synch.test");
    expect(updateApiBaseUrl).not.toHaveBeenCalled();

    await saveButton?.click();
    expect(updateApiBaseUrl).toHaveBeenCalledWith("https://custom.synch.test");
    expect(getNotices()).toContainEqual({ message: t("server.saved") });
  });

  it("saves the self-hosted server URL when Enter is pressed", async () => {
    const updateApiBaseUrl = vi.fn(async () => {});
    openSettingsTab({ getApiBaseUrl: () => "https://api.synch.test", updateApiBaseUrl });

    const apiBaseUrlInput = getTextComponents()[0];
    await apiBaseUrlInput?.change("https://custom.synch.test");
    await apiBaseUrlInput?.pressKey("Enter");

    expect(updateApiBaseUrl).toHaveBeenCalledWith("https://custom.synch.test");
    expect(getNotices()).toContainEqual({ message: t("server.saved") });
  });

  it("does not show the self-hosted server URL saved notice when saving fails", async () => {
    const updateApiBaseUrl = vi.fn(async () => {
      throw new Error("API base URL must be a valid http:// or https:// URL.");
    });
    openSettingsTab({ getApiBaseUrl: () => "https://api.synch.test", updateApiBaseUrl });

    await getTextComponents()[0]?.change("not-a-url");
    await getButtonComponents()[1]?.click();

    expect(getNotices()).toEqual([
      {
        message: t("server.saveFailed", {
          message: "API base URL must be a valid http:// or https:// URL.",
        }),
        timeout: undefined,
      },
    ]);
    expect(getNotices()[0]?.message).toContain(
      "API base URL must be a valid http:// or https:// URL.",
    );
  });

  it("does not show the default API base URL before sign-in", async () => {
    const updateApiBaseUrl = vi.fn(async () => {});
    openSettingsTab({ getApiBaseUrl: () => "https://api.synch.run", updateApiBaseUrl });

    expect(getToggleComponents()[0]?.value).toBe(false);
    expect(getTextComponents()).toEqual([]);
    expect(buttonTexts()).not.toContain(t("save"));
    expect(updateApiBaseUrl).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "loads the organization only when connected settings render (blocked=%s)",
    (blocked) => {
      const ensureVaultSettings = vi.fn(async () => {});
      const tab = createConnectedSettingsTab({
        ensureVaultSettings,
        getOrganizationRole: () => null,
        getServerCompatibilityStatus: () =>
          blocked
            ? { state: "sync_unavailable", currentVersion: "1.0.0", message: t("sync.unavailable") }
            : { state: "idle" },
      });
      tab.getSettingDefinitions();
      expect(ensureVaultSettings).not.toHaveBeenCalled();
      tab.open();
      expect(ensureVaultSettings).toHaveBeenCalledTimes(1);
    },
  );

  it("skips the organization lookup until a vault is connected", () => {
    const ensureVaultSettings = vi.fn(async () => {});
    openSettingsTab({
      hasAuthenticatedSession: () => true,
      hasConnectedRemoteVault: () => false,
      ensureVaultSettings,
    });
    expect(ensureVaultSettings).not.toHaveBeenCalled();
  });

  it("loads the self-hosted version once per open tab and reloads it on reopen", async () => {
    const health = { ok: true, service: "synch-api" };
    const request = vi
      .fn()
      .mockResolvedValueOnce({ status: 200, json: { ...health, version: "2026.12.13.1" } })
      .mockResolvedValueOnce({ status: 200, json: health })
      .mockRejectedValueOnce(new Error("offline"));
    setRequestUrlMock(request);
    const loaded = Promise.withResolvers<void>();
    const offline = Promise.withResolvers<void>();
    const setDesc = Setting.prototype.setDesc;
    const spy = vi.spyOn(Setting.prototype, "setDesc").mockImplementation(function (
      this: Setting,
      value,
    ) {
      if (value === "https://custom.test/api/ (2026.12.13.1)") loaded.resolve();
      if (value === `https://custom.test/api/ (${t("server.versionUnknown")})`) offline.resolve();
      return setDesc.call(this, value);
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const tab = createConnectedSettingsTab({ getApiBaseUrl: () => "https://custom.test/api/" });
    tab.getSettingDefinitions();
    expect(request).not.toHaveBeenCalled();
    tab.open();
    expect(getSettingNames()).toContain(t("server.heading"));
    await loaded.promise;
    expect(getSettingDescriptions()).toContain("https://custom.test/api/ (2026.12.13.1)");
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://custom.test/api/health" }),
    );
    tab.refresh();
    expect(request).toHaveBeenCalledTimes(1);
    expect(findButton(t("refresh"))).toBeFalsy();
    tab.hide();
    tab.open();
    expect(request).toHaveBeenCalledTimes(2);
    await offline.promise;
    expect(getSettingDescriptions()).toContain(
      `https://custom.test/api/ (${t("server.versionUnknown")})`,
    );
    tab.hide();
    tab.open();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("skips server version requests on official cloud", () => {
    const request = vi.fn();
    setRequestUrlMock(request);
    openConnectedSettingsTab();
    expect(getSettingNames()).not.toContain(t("server.version"));
    expect(request).not.toHaveBeenCalled();
  });

  it("shows a read-only current server row instead of editable URL controls after sign-in", () => {
    const updateApiBaseUrl = vi.fn(async () => {});
    openSettingsTab({
      hasAuthenticatedSession: () => true,
      getApiBaseUrl: () => "https://api.synch.test",
      updateApiBaseUrl,
    });

    expect(getSettingNames()).toContain(t("server.current"));
    expect(getSettingDescriptions()).toContain(
      t("server.currentSignedInDesc", { url: "https://api.synch.test" }),
    );
    expect(getSettingNames()).not.toContain(t("server.url"));
    expect(getSettingNames()).toContain(t("server.heading"));
    expect(getSettingDescriptions()).toContain("https://api.synch.test");
    expect(getTextComponents()).toEqual([]);
    expect(buttonTexts()).not.toContain(t("save"));
    expect(buttonTexts()).not.toContain(t("setupUri.export"));
    expect(updateApiBaseUrl).not.toHaveBeenCalled();
  });

  it("shows Export device setup on the read-only Server row when a vault is connected", async () => {
    const openExportDeviceSetup = vi.fn(async () => {});
    openConnectedSettingsTab({
      getApiBaseUrl: () => "https://sync.example.com",
      openExportDeviceSetup,
    });

    expect(getSettingNames()).toContain(t("server.heading"));
    expect(getSettingDescriptions()).toContain("https://sync.example.com");
    await findButton(t("setupUri.export"))?.click();
    expect(openExportDeviceSetup).toHaveBeenCalledTimes(1);
  });

  it("opens Import Setup URI from signed-out settings", async () => {
    const openImportSetupUri = vi.fn(async () => {});
    openSettingsTab({
      hasAuthenticatedSession: () => false,
      openImportSetupUri,
    });

    await findButton(t("setupUri.import"))?.click();
    expect(openImportSetupUri).toHaveBeenCalledTimes(1);
  });

  it("hides the read-only current server row for signed-in official cloud users", () => {
    openConnectedSettingsTab({ getApiBaseUrl: () => "https://api.synch.run" });

    expect(getSettingNames()).not.toContain(t("server.current"));
  });

  it.each([
    ["owner", true, true],
    ["admin", true, true],
    ["member", false, false],
    [null, false, false],
  ] as const)(
    "limits management settings for organization role %s",
    (role, subscription, management) => {
      const ensureSubscriptionStatusCheck = vi.fn(async () => {});
      openConnectedSettingsTab({ getOrganizationRole: () => role, ensureSubscriptionStatusCheck });

      expect(getSettingNames().includes(t("subscription.label"))).toBe(subscription);
      expect(getSettingNames().includes(t("vault.manage"))).toBe(management);
      expect(ensureSubscriptionStatusCheck).toHaveBeenCalledTimes(management ? 1 : 0);
      expect(getSettingNames()).toContain(t("sync.label"));
    },
  );

  it.each([
    ["https://server.example", true, true],
    ["https://server.example", false, false],
    ["https://api.synch.run", true, false],
  ] as const)(
    "preserves legacy management for %s only when the API is unavailable (%s)",
    (url, unavailable, management) => {
      openConnectedSettingsTab({
        getApiBaseUrl: () => url,
        getOrganizationRole: () => null,
        isOrganizationRoleApiUnavailable: () => unavailable,
      });

      expect(getSettingNames().includes(t("vault.manage"))).toBe(management);
      expect(getSettingNames()).not.toContain(t("subscription.label"));
    },
  );

  it("shows subscription status after vault connection", () => {
    const ensureSubscriptionStatusCheck = vi.fn(async () => {});
    openConnectedSettingsTab({ ensureSubscriptionStatusCheck });

    expect(ensureSubscriptionStatusCheck).toHaveBeenCalledTimes(1);
    expect(getSettingNames()).toContain(t("subscription.label"));
    expect(getSettingDescriptions()).toContain(t("subscription.checking"));
  });

  it("shows subscription status and upgrade action for signed-in official cloud users without a connected vault", async () => {
    const ensureSubscriptionStatusCheck = vi.fn(async () => {});
    const openUpgradePage = vi.fn();
    openSettingsTab({
      hasAuthenticatedSession: () => true,
      hasConnectedRemoteVault: () => false,
      getOrganizationRole: () => null,
      ensureSubscriptionStatusCheck,
      getSubscriptionStatus: () => ({
        state: "loaded",
        planId: "free",
        billingInterval: null,
        active: false,
        status: "none",
        cancelAtPeriodEnd: false,
        periodEnd: null,
      }),
      openUpgradePage,
    });

    expect(ensureSubscriptionStatusCheck).toHaveBeenCalledTimes(1);
    expect(getSettingNames()).toContain(t("subscription.label"));
    expect(getSettingDescriptions()).toContain(
      t("subscription.planWithLimit", { plan: t("subscription.freePlan"), limit: "30 MB" }),
    );
    await findButton(t("subscription.upgrade"))?.click();
    expect(openUpgradePage).toHaveBeenCalledTimes(1);
  });

  it("hides subscription settings for signed-in self-hosted users without a connected vault", () => {
    const ensureSubscriptionStatusCheck = vi.fn(async () => {});
    openSettingsTab({
      hasAuthenticatedSession: () => true,
      hasConnectedRemoteVault: () => false,
      getApiBaseUrl: () => "https://custom.synch.test",
      getOrganizationRole: () => null,
      ensureSubscriptionStatusCheck,
    });

    expect(ensureSubscriptionStatusCheck).not.toHaveBeenCalled();
    expect(getSettingNames()).not.toContain(t("subscription.label"));
  });

  it("hides subscription settings for custom API servers", () => {
    const ensureSubscriptionStatusCheck = vi.fn(async () => {});
    openConnectedSettingsTab({
      getApiBaseUrl: () => "https://custom.synch.test",
      ensureSubscriptionStatusCheck,
    });

    expect(ensureSubscriptionStatusCheck).not.toHaveBeenCalled();
    expect(getSettingNames()).not.toContain(t("subscription.label"));
    expect(getSettingDescriptions()).not.toContain(t("subscription.checking"));
  });

  it("opens the upgrade page from free subscription settings", async () => {
    const openUpgradePage = vi.fn();
    openConnectedSettingsTab({
      getSubscriptionStatus: () => ({
        state: "loaded",
        planId: "free",
        billingInterval: null,
        active: false,
        status: "none",
        cancelAtPeriodEnd: false,
        periodEnd: null,
      }),
      openUpgradePage,
    });

    expect(getSettingDescriptions()).toContain(
      t("subscription.planWithLimit", { plan: t("subscription.freePlan"), limit: "30 MB" }),
    );
    const upgradeButton = findButton(t("subscription.upgrade"));
    await upgradeButton?.click();

    expect(openUpgradePage).toHaveBeenCalledTimes(1);
  });

  it("shows Starter limit with Upgrade to Plus and Manage subscription buttons", async () => {
    const openUpgradePage = vi.fn();
    const openBillingManagementPage = vi.fn();
    openConnectedSettingsTab({
      getOrganizationRole: () => "admin",
      getSubscriptionStatus: () => ({
        state: "loaded",
        planId: "starter",
        billingInterval: "annual",
        active: true,
        status: "active",
        cancelAtPeriodEnd: false,
        periodEnd: "2026-05-09T00:00:00.000Z",
      }),
      openUpgradePage,
      openBillingManagementPage,
    });

    expect(getSettingDescriptions()).toContain(
      t("subscription.planWithLimit", { plan: t("subscription.starterPlan"), limit: "1 GB" }),
    );
    const upgradeToPlusButton = findButton(t("subscription.upgradeToPlus"));
    expect(upgradeToPlusButton?.cta).toBe(true);
    await upgradeToPlusButton?.click();
    expect(openUpgradePage).toHaveBeenCalledTimes(1);

    const manageButton = findButton(t("subscription.manage"));
    await manageButton?.click();
    expect(openBillingManagementPage).toHaveBeenCalledTimes(1);
  });

  it("shows Plus limit with Manage subscription only", async () => {
    const openBillingManagementPage = vi.fn();
    openConnectedSettingsTab({
      getSubscriptionStatus: () => ({
        state: "loaded",
        planId: "plus",
        billingInterval: "monthly",
        active: true,
        status: "active",
        cancelAtPeriodEnd: false,
        periodEnd: "2026-05-09T00:00:00.000Z",
      }),
      openBillingManagementPage,
    });

    expect(getSettingDescriptions()).toContain(
      t("subscription.planWithLimit", { plan: t("subscription.plusPlan"), limit: "5 GB" }),
    );
    expect(findButton(t("subscription.upgradeToPlus"))).toBeUndefined();
    const manageButton = findButton(t("subscription.manage"));
    await manageButton?.click();
    expect(openBillingManagementPage).toHaveBeenCalledTimes(1);
  });

  it("shows canceling paid subscription period end", () => {
    openConnectedSettingsTab({
      getSubscriptionStatus: () => ({
        state: "loaded",
        planId: "starter",
        billingInterval: "monthly",
        active: true,
        status: "active",
        cancelAtPeriodEnd: true,
        periodEnd: "2026-05-09T00:00:00.000Z",
      }),
    });

    expect(getSettingDescriptions()).toContain(
      t("subscription.canceling", {
        plan: t("subscription.planWithLimit", {
          plan: t("subscription.starterPlan"),
          limit: "1 GB",
        }),
        periodEnd: "May 9, 2026",
      }),
    );
  });

  it("can retry failed subscription status checks", async () => {
    const retrySubscriptionStatusCheck = vi.fn(async () => {});
    openConnectedSettingsTab({
      getSubscriptionStatus: () => ({ state: "failed", error: "offline" }),
      retrySubscriptionStatusCheck,
    });

    expect(getSettingDescriptions()).toContain(t("subscription.failed"));
    const refreshButton = findButton(t("refresh"));
    await refreshButton?.click();

    expect(retrySubscriptionStatusCheck).toHaveBeenCalledTimes(1);
  });

  it("disables the self-hosted server URL during device sign-in", async () => {
    const updateApiBaseUrl = vi.fn(async () => {});
    openSettingsTab({
      isDeviceLoginInProgress: () => true,
      getApiBaseUrl: () => "https://api.synch.test",
      updateApiBaseUrl,
    });

    expect(getToggleComponents()[0]?.disabled).toBe(true);
    const apiBaseUrlInput = getTextComponents()[0];
    const saveButton = findButton(t("save"));
    expect(apiBaseUrlInput?.disabled).toBe(true);
    expect(saveButton?.disabled).toBe(true);

    await apiBaseUrlInput?.change("https://custom.synch.test");
    await saveButton?.click();

    expect(updateApiBaseUrl).not.toHaveBeenCalled();
  });

  it("disables the self-hosted server URL while a vault is connected", async () => {
    const updateApiBaseUrl = vi.fn(async () => {});
    openSettingsTab({
      hasConnectedRemoteVault: () => true,
      getApiBaseUrl: () => "https://api.synch.test",
      updateApiBaseUrl,
    });

    expect(getToggleComponents()[0]?.disabled).toBe(true);
    const apiBaseUrlInput = getTextComponents()[0];
    const saveButton = getButtonComponents()[1];
    expect(apiBaseUrlInput?.disabled).toBe(true);
    expect(saveButton?.disabled).toBe(true);
    expect(getSettingDescriptions()[1]).toBe(t("server.descDisconnectVault"));

    await apiBaseUrlInput?.change("https://custom.synch.test");
    await saveButton?.click();

    expect(updateApiBaseUrl).not.toHaveBeenCalled();
  });

  it("hides the sign-in button and shows sign out when already signed in", () => {
    openSettingsTab({ hasAuthenticatedSession: () => true, isDeviceLoginInProgress: () => false });

    const labels = buttonTexts();
    expect(labels).not.toContain(t("auth.signInOnThisDevice"));
    expect(labels).not.toContain(t("auth.openSignInAgain"));
    expect(labels).not.toContain(t("cancel"));
    expect(labels).toContain(t("auth.signOut"));
  });

  it("does not own remote storage usage watching while visible", () => {
    const watchStorageStatus = vi.fn();
    const unwatchStorageStatus = vi.fn();
    const tab = openConnectedSettingsTab({ watchStorageStatus, unwatchStorageStatus });
    tab.open();
    tab.hide();

    expect(watchStorageStatus).not.toHaveBeenCalled();
    expect(unwatchStorageStatus).not.toHaveBeenCalled();
  });

  it("does not watch remote storage usage when a hidden settings tab refreshes", () => {
    const watchStorageStatus = vi.fn();
    const tab = createConnectedSettingsTab({ watchStorageStatus });

    tab.refresh();

    expect(watchStorageStatus).toHaveBeenCalledTimes(0);
  });

  it("does not watch remote storage usage without a connected vault", () => {
    const watchStorageStatus = vi.fn();
    openSettingsTab({
      hasAuthenticatedSession: () => true,
      hasConnectedRemoteVault: () => false,
      watchStorageStatus,
    });

    expect(watchStorageStatus).toHaveBeenCalledTimes(0);
  });

  // Obsidian's declarative settings renderer only keeps the DOM nodes it
  // tracks: after each render pass the group's children are reset to the
  // definitions' settingEls, so content rendered outside the provided row
  // (e.g. into group.listEl) is silently discarded and a removed row is
  // re-attached empty.
  it("keeps declarative render output inside the tracked setting row", () => {
    const scenarios = [
      {},
      { hasAuthenticatedSession: () => true, hasConnectedRemoteVault: () => true },
      {
        getAuthReadiness: () => ({
          state: "pending_network" as const,
          token: "stored-token",
        }),
        // The network-required row has no render callback; an available
        // update keeps this scenario exercising a rendered row.
        getCommunityPluginUpdateStatus: () => ({
          state: "update_available" as const,
          currentVersion: "0.0.1",
          latestVersion: "0.0.2",
        }),
      },
    ];

    for (const overrides of scenarios) {
      const tab = createSettingsTab(overrides);
      const renderDefinitions = flattenDefinitions(tab.getSettingDefinitions()).flatMap(
        (definition) => ("render" in definition && definition.render ? [definition.render] : []),
      );
      expect(renderDefinitions.length).toBeGreaterThan(0);

      for (const render of renderDefinitions) {
        const setting = new Setting(null);
        let usedGroupListEl = false;
        const group = {
          get listEl(): unknown {
            usedGroupListEl = true;
            return undefined;
          },
        };

        render(setting as unknown as ObsidianSetting, group as unknown as SettingGroup);

        expect(setting.settingEl.detached).toBe(false);
        expect(usedGroupListEl).toBe(false);
      }
    }
  });

  it("exposes declarative setting definitions for Obsidian settings search", () => {
    const tab = createConnectedSettingsTab();

    const definitions = tab.getSettingDefinitions();
    const names = flattenDefinitions(definitions).map((item) =>
      "name" in item ? item.name : item.heading,
    );

    expect(definitions.length).toBeGreaterThan(0);
    expect(names).toEqual(
      expect.arrayContaining([
        t("sync.label"),
        t("images"),
        t("sync.frequency"),
        t("diagnostics.header"),
      ]),
    );
  });
});

function flattenDefinitions(items: SettingDefinitionItem[]): SettingDefinitionItem[] {
  return items.flatMap((item) => [
    item,
    ...("items" in item ? flattenDefinitions(item.items ?? []) : []),
  ]);
}
