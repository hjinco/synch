/** @jest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { t } from "../../i18n";
import { Platform, apiVersion, setApiVersion, getNotices, getOpenedMenus, resetObsidianMocks } from "../../test-stubs/obsidian";
import type { SynchStorageDisplayState, SynchSyncState } from "../contracts";
import { createState, createStatusPlugin, statusCases } from "./__tests__/status-helpers";
import { getStorageDisplayState } from "../../adapters/storage-warning";
import { SynchMobileStatusIndicator } from "./mobile-status-indicator";

function render(...args: Parameters<typeof createState>) {
  const plugin = createStatusPlugin();
  const state = createState(...args);
  const indicator = new SynchMobileStatusIndicator(plugin, state);
  const command = { id: "show-sync-status", name: t("status.show"), icon: "cloud" };
  indicator.initialize(command);
  return { plugin, state, indicator, command, unload: () => plugin.cleanupCallbacks.forEach(fn => fn()) };
}

function noticeContent() {
  const message = getNotices()[0]?.message;
  if (!(message instanceof DocumentFragment)) throw new Error("Missing notice fragment");
  return message;
}

describe("mobile sync status", () => {
  beforeEach(() => {
    resetObsidianMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it.each(statusCases)("opens the current %s status without a floating button", (state, percent, icon, label) => {
    const { indicator, command, unload } = render(state, percent);
    vi.advanceTimersByTime(250);
    expect(command.icon).toBe(state === "syncing" || state === "reconciling" ? "loader" : "cloud");
    expect(document.querySelector(".synch-mobile-status-indicator")).toBeNull();
    expect(getNotices()).toHaveLength(0);
    indicator.showMenu();
    const menu = getOpenedMenus()[0]!;
    expect(menu.items[0]).toMatchObject({ title: label, disabled: true, icon });
    expect(menu.shownAtPosition?.doc).toBe(document);
    unload();
  });

  it("only redraws a pinned native navigation button", () => {
    const previous = { isMobile: Platform.isMobile, isPhone: Platform.isPhone };
    const version = apiVersion;
    const redraw = vi.fn();
    window.addEventListener("resize", redraw);
    try {
      Object.assign(Platform, { isMobile: true, isPhone: true });
      setApiVersion("1.16.0");
      document.body.classList.add("has-native-chrome");
      let state: SynchSyncState = "syncing";
      const { plugin, indicator, command, unload } = render(state, 20, { getSyncState: () => state });
      const commands = ["synch:sync-now"];
      Object.assign(plugin.app, { vault: { config: { mobileNavbarCommands: commands } } });
      vi.advanceTimersByTime(300);
      state = "up_to_date";
      indicator.refresh();
      expect(redraw).not.toHaveBeenCalled();

      commands.push("synch:show-sync-status");
      state = "syncing";
      indicator.refresh();
      vi.advanceTimersByTime(300);
      expect(command.icon).toBe("loader");
      indicator.refresh();
      expect(redraw).toHaveBeenCalledOnce();
      state = "offline";
      indicator.refresh();
      expect(command.icon).toBe("cloud");
      expect(redraw).toHaveBeenCalledTimes(2);
      unload();
    } finally {
      document.body.classList.remove("has-native-chrome");
      Object.assign(Platform, previous);
      setApiVersion(version);
      window.removeEventListener("resize", redraw);
    }
  });

  it("skips icon changes for brief transfers and unload", () => {
    let state: SynchSyncState = "syncing";
    const { indicator, command, unload } = render(state, 20, { getSyncState: () => state });
    vi.advanceTimersByTime(200);
    state = "up_to_date";
    indicator.refresh();
    vi.advanceTimersByTime(500);
    expect(command.icon).toBe("cloud");
    state = "syncing";
    indicator.refresh();
    unload();
    vi.advanceTimersByTime(500);
    expect(command.icon).toBe("cloud");
  });

  it("keeps background sync quiet and reads fresh progress each time the menu opens", () => {
    let state: SynchSyncState = "reconciling";
    const { indicator, command, unload } = render(state, 40, { getSyncState: () => state });
    vi.advanceTimersByTime(5_000);
    state = "syncing";
    indicator.refresh();
    vi.advanceTimersByTime(10_000);
    expect(getNotices()).toHaveLength(0);
    indicator.showMenu();
    expect(getOpenedMenus()[0]?.items[0]?.title).toContain("40%");
    expect(command.icon).toBe("loader");
    state = "up_to_date";
    indicator.refresh();
    expect(command.icon).toBe("cloud");
    getOpenedMenus()[0]!.hide();
    indicator.showMenu();
    expect(getOpenedMenus()[1]?.items[0]?.icon).toBe("check");
    expect(getNotices()).toHaveLength(0);
    unload();
  });

  it("offers the conflict count, recording controls, logs and settings from the menu", async () => {
    const { indicator, state, plugin } = render("up_to_date", 100, {
      getConflictCount: () => 2, isRecordingSyncLogs: () => true,
    });
    indicator.showMenu();
    const items = getOpenedMenus()[0]!.items;
    expect(items[0]?.title).toContain(t("diagnostics.recording"));
    await items.find(item => item.title.includes(t("conflict.badge", { count: 2 })))?.click();
    await items.find(item => item.title === t("diagnostics.stopRecording"))?.click();
    await items.find(item => item.title === t("diagnostics.open"))?.click();
    await items.find(item => item.title === t("status.openSettings"))?.click();
    expect(state.openConflictPane).toHaveBeenCalledOnce();
    expect(state.setRecordingSyncLogs).toHaveBeenCalledWith(false);
    expect(state.openSyncLogs).toHaveBeenCalledOnce();
    expect(state.setSyncEnabled).not.toHaveBeenCalled();
    expect(plugin.openedSettings).toEqual(["open", "synch"]);
  });

  it("warns when the first storage snapshot is full without a rejected upload", () => {
    const { indicator } = render("up_to_date", 100, {
      getStorageDisplayState: () => getStorageDisplayState({ storageUsedBytes: 100, storageLimitBytes: 100 }),
    });
    indicator.refresh();
    expect(getNotices()).toHaveLength(1);
    expect(noticeContent().textContent).toContain(t("storage.needsMore"));
  });

  it("warns once per storage tier, opens settings and leaves quota errors to the controller", () => {
    let storage: SynchStorageDisplayState = "approaching_limit";
    const { indicator, plugin } = render("up_to_date", 100, {
      getStorageDisplayState: () => storage,
      hasStorageQuotaIssue: () => storage === "needs_more_storage",
    });
    indicator.refresh();
    expect(getNotices()).toHaveLength(1);
    expect(noticeContent().textContent).toContain(t("status.storageApproachingLimit"));
    noticeContent().querySelector("button")?.click();
    expect(plugin.openedSettings).toEqual(["open", "synch"]);
    storage = "near_limit";
    indicator.refresh();
    expect(noticeContent().textContent).toContain(t("status.storageAlmostFull"));
    storage = "needs_more_storage";
    indicator.refresh();
    expect(getNotices()).toHaveLength(1);
  });
});
