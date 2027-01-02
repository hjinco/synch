/** @jest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { setSynchLanguagePreference, t } from "../../i18n";
import {
  Platform, apiVersion, setApiVersion, findButton, getCreatedElementTexts, getNotices, getOpenModals,
  getSettingNames, resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { createConnectedSettingsTab, openConnectedSettingsTab, openSettingsTab } from "./__tests__/settings-tab-helpers";

const mobile = Platform.isMobile;
const phone = Platform.isPhone;
const version = apiVersion;
beforeEach(() => {
  resetObsidianMocks();
  Platform.isMobile = true;
  Platform.isPhone = true;
  setApiVersion("1.16.0");
  document.body.classList.add("has-native-chrome");
});
afterEach(() => {
  document.body.classList.remove("has-native-chrome", "has-native-bar", "is-native-sheet");
  Platform.isMobile = mobile;
  Platform.isPhone = phone;
  setApiVersion(version);
  vi.unstubAllGlobals();
  setSynchLanguagePreference("auto");
});

it("omits the navigation guide on desktop", () => {
  Platform.isMobile = false;
  openConnectedSettingsTab();
  expect(getSettingNames()).not.toContain(t("navigation.heading"));
  expect(findButton(t("navigation.guide"))).toBeUndefined();
});

it.each(["1.13.0", "1.15.9"])("omits the guide on Obsidian %s", version => {
  setApiVersion(version);
  openConnectedSettingsTab();
  expect(getSettingNames()).not.toContain(t("navigation.heading"));
});

it("omits the guide without native navigation or a connected vault", () => {
  openSettingsTab({ hasAuthenticatedSession: () => false });
  openSettingsTab({ hasAuthenticatedSession: () => true, hasConnectedRemoteVault: () => false });
  Platform.isPhone = false;
  openConnectedSettingsTab();
  Platform.isPhone = true;
  document.body.classList.remove("has-native-chrome");
  openConnectedSettingsTab();
  expect(getSettingNames()).not.toContain(t("navigation.heading"));
});

it("checks the current pinned command list every time settings open", () => {
  setApiVersion("1.16.2");
  const tab = createConnectedSettingsTab();
  const config = { mobileNavbarCommands: ["synch:sync-now", "synch:show-sync-status"] };
  Object.assign(tab.app, { vault: { config } });
  tab.open();
  expect(getSettingNames()).not.toContain(t("navigation.heading"));
  config.mobileNavbarCommands.pop();
  tab.open();
  expect(getSettingNames()).toContain(t("navigation.heading"));
});

it("shows the localized mobile instructions and only copies on request", async () => {
  setSynchLanguagePreference("ko");
  const writeText = vi.fn(async () => {});
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  openConnectedSettingsTab();
  const names = getSettingNames();
  const sync = names.indexOf(t("sync.label"));
  expect(sync).toBeGreaterThanOrEqual(0);
  expect(names.slice(sync + 1, sync + 4)).toEqual([
    t("navigation.heading"), t("navigation.title"), t("storage.label"),
  ]);
  await findButton(t("navigation.guide"))?.click();
  expect(getOpenModals()[0]?.titleEl.text).toBe(t("navigation.title"));
  expect(getCreatedElementTexts()).toContain(t("navigation.select", { command: t("status.show") }));
  expect(writeText).not.toHaveBeenCalled();
  await findButton(t("navigation.copy"))?.click();
  expect(writeText).toHaveBeenCalledWith("동기화 상태 보기");
  expect(getNotices().at(-1)?.message).toBe(t("navigation.copied"));
});

it("keeps the command visible if the mobile clipboard is unavailable", async () => {
  vi.stubGlobal("navigator", {});
  openConnectedSettingsTab();
  await findButton(t("navigation.guide"))?.click();
  await findButton(t("navigation.copy"))?.click();
  expect(getNotices().at(-1)?.message).toBe(t("navigation.copyFailed"));
  expect(getOpenModals()).toHaveLength(1);
  expect(getSettingNames()).toContain(t("status.show"));
});
