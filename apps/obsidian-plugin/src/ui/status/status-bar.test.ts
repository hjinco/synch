/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { createState, createStatusPlugin, statusCases, storageWarnings } from "./__tests__/status-helpers";

import { getStorageDisplayState } from "../../adapters/storage-warning";
import { t } from "../../i18n";
import { getNotices, getOpenedMenus, resetObsidianMocks } from "../../test-stubs/obsidian";
import { SynchStatusBar } from "./status-bar";

function getStatusButton(item: HTMLElement): HTMLButtonElement {
  const button = item.firstElementChild;
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error("Expected native button inside status bar item");
  }
  return button;
}

function getStatusIcon(item: HTMLElement): HTMLElement {
  const button = getStatusButton(item);
  const icon = button.firstElementChild;
  if (!(icon instanceof HTMLElement)) {
    throw new Error("Expected icon element inside status bar button");
  }
  return icon;
}

function renderStatusBar(...args: Parameters<typeof createState>) {
  const plugin = createStatusPlugin();
  const state = createState(...args);
  new SynchStatusBar(plugin, state).initialize();
  return Object.assign(plugin, { state });
}

describe("SynchStatusBar", () => {
  beforeEach(resetObsidianMocks);

  it("creates a custom Synch status bar item with a native menu button", () => {
    const plugin = renderStatusBar("syncing", 37);

    expect(plugin.addedStatusBarItems).toHaveLength(1);
    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const icon = getStatusIcon(item);

    expect(item.textContent).toBe("");
    expect(item.children).toHaveLength(1);
    expect(button.classList).toContain("synch-status-bar-button");
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(button.children).toHaveLength(1);
    expect(icon.classList).toContain("synch-status-bar-icon");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expect(item.classList).toContain("synch-status-bar");
    expect(item.hasAttribute("role")).toBe(false);
    expect(item.hasAttribute("title")).toBe(false);
    expect(button.getAttribute("type")).toBe("button");
    expect(button.hasAttribute("title")).toBe(false);
  });

  it("uses one progress reading per refresh and clears stale warnings", () => {
    const plugin = createStatusPlugin();
    let percent = 10;
    let warning = true;
    const bar = new SynchStatusBar(plugin, createState("syncing", 10, {
      getSyncPercent: () => ++percent,
      getStorageDisplayState: () => warning ? "near_limit" : "normal",
    }));
    bar.initialize();
    const item = plugin.addedStatusBarItems[0];
    expect(item.getAttribute("data-synch-sync-percent")).toBe("11");
    warning = false;
    bar.refresh();
    expect(item.getAttribute("data-synch-sync-percent")).toBe("12");
    expect(getStatusButton(item).getAttribute("aria-label")).toBe(t("sync.status", { label: t("sync.state.syncing"), percent: 12 }));
    expect(getStatusIcon(item).getAttribute("data-icon")).toBe("loader");
    expect(item.getAttribute("data-synch-storage-warning")).toBe("false");
    expect(item.getAttribute("data-synch-storage-state")).toBe("normal");
    expect(item.classList).not.toContain("synch-status-storage-warning");
  });

  it("opens a native status menu on click with status header and all six actions", async () => {
    const plugin = renderStatusBar("syncing", 64, {
      getSyncProgress: () => ({ direction: "pull", completedEntries: 8, totalEntries: 12, totalKnown: true }),
    });
    getStatusButton(plugin.addedStatusBarItems[0]).click();

    const menus = getOpenedMenus();
    expect(menus).toHaveLength(1);
    const menu = menus[0]!;
    expect(menu.shownAtPosition).not.toBeNull();
    expect(menu.items.map((item) => item.title)).toEqual([
      "Downloading 64% · 8/12 completed",
      t("sync.stop"),
      t("sync.now"),
      t("diagnostics.open"),
      t("deleted.header"),
      t("status.openConflicts"),
      t("status.openSettings"),
    ]);
    expect(menu.items[0]?.disabled).toBe(true);
    expect(menu.items[0]?.icon).toBe("loader");
    expect(menu.items[2]?.disabled).toBe(false);

    await menu.items[1]!.click();
    expect(plugin.state.setSyncEnabled).toHaveBeenCalledWith(false);
    await menu.items[2]!.click();
    expect(plugin.state.syncNow).toHaveBeenCalledTimes(1);
    await menu.items[3]!.click();
    expect(plugin.state.openSyncLogs).toHaveBeenCalledTimes(1);
    await menu.items[4]!.click();
    expect(plugin.state.openDeletedFiles).toHaveBeenCalledTimes(1);
    await menu.items[5]!.click();
    expect(plugin.state.openConflictPane).toHaveBeenCalledTimes(1);
    await menu.items[6]!.click();
    expect(plugin.openedSettings).toEqual(["open", "synch"]);
  });

  it("shows Start sync and disables Sync now when sync is paused", async () => {
    const plugin = renderStatusBar("paused", 0);
    getStatusButton(plugin.addedStatusBarItems[0]).click();

    const menu = getOpenedMenus()[0]!;
    expect(menu.items[1]?.title).toBe(t("sync.start"));
    expect(menu.items[1]?.icon).toBe("play");
    expect(menu.items[2]?.disabled).toBe(true);

    await menu.items[1]!.click();
    expect(plugin.state.setSyncEnabled).toHaveBeenCalledWith(true);
    await menu.items[2]!.click();
    expect(plugin.state.syncNow).not.toHaveBeenCalled();
  });

  it("disables Sync now when no remote vault is connected", () => {
    const plugin = renderStatusBar("not_ready", 0, {
      isSyncEnabled: () => true,
      hasConnectedRemoteVault: () => false,
    });
    getStatusButton(plugin.addedStatusBarItems[0]).click();

    const menu = getOpenedMenus()[0]!;
    expect(menu.items[2]?.disabled).toBe(true);
  });

  it("shows a notice if pausing sync fails from the status menu", async () => {
    const plugin = renderStatusBar("up_to_date", 100, {
      setSyncEnabled: vi.fn(async () => {
        throw new Error("disk full");
      }),
    });
    getStatusButton(plugin.addedStatusBarItems[0]).click();

    await getOpenedMenus()[0]!.items[1]!.click();
    await Promise.resolve();
    expect(getNotices().map((notice) => notice.message)).toContain(t("sync.pauseSaveFailed"));
  });

  it.each(statusCases)("maps %s to status bar attributes and classes", (state, percent, icon, label) => {
    const plugin = renderStatusBar(state, percent);
    const item = plugin.addedStatusBarItems[0];
    expect(item.classList).toContain(`synch-status-${state.replaceAll("_", "-")}`);
    expect(item.getAttribute("data-synch-sync-state")).toBe(state);
    expect(item.getAttribute("data-synch-sync-percent")).toBe(String(percent));
    expect(getStatusButton(item).getAttribute("aria-label")).toBe(label);
    expect(getStatusIcon(item).getAttribute("data-icon")).toBe(icon);
  });

  it.each(storageWarnings)(
    "shows a storage warning at %i%% usage while %s",
    (used, state, warning, className, label) => {
      const plugin = renderStatusBar(state, state === "paused" ? 0 : 100, {
        getStorageDisplayState: () => getStorageDisplayState({ storageUsedBytes: used, storageLimitBytes: 100 }),
      });
      const item = plugin.addedStatusBarItems[0];
      expect(item.classList).toContain(`synch-status-${state.replaceAll("_", "-")}`);
      expect(getStatusButton(item).getAttribute("aria-label")).toBe(t(label));
      expect(getStatusIcon(item).getAttribute("data-icon")).toBe("triangle-alert");
      expect([...item.classList].filter(cls => cls.startsWith("synch-status-storage-"))).toEqual([className]);
      expect(item.getAttribute("data-synch-sync-state")).toBe(state);
      expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
      expect(item.getAttribute("data-synch-storage-state")).toBe(warning);
    },
  );

  it("displays a clickable conflict count badge and clears it at zero", () => {
    const plugin = createStatusPlugin();
    let conflictCount = 3;
    let openedConflicts = 0;
    const bar = new SynchStatusBar(plugin, {
      ...createState("up_to_date", 100),
      getConflictCount: () => conflictCount,
      openConflictPane: async () => {
        openedConflicts += 1;
      },
    });
    bar.initialize();

    const item = plugin.addedStatusBarItems[0];
    const badge = item.querySelector(".synch-status-bar-conflicts") as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.textContent).toBe("3 conflicts");
    expect(item.getAttribute("data-synch-conflict-count")).toBe("3");
    expect(item.classList.contains("synch-status-has-conflicts")).toBe(true);

    badge.click();
    expect(openedConflicts).toBe(1);
    expect(plugin.openedSettings).toEqual([]);

    conflictCount = 1;
    bar.refresh();
    expect(badge.textContent).toBe("1 conflict");

    conflictCount = 0;
    bar.refresh();
    expect(item.querySelector(".synch-status-bar-conflicts")).toBeNull();
    expect(item.getAttribute("data-synch-conflict-count")).toBe("0");
    expect(item.classList.contains("synch-status-has-conflicts")).toBe(false);
    expect(item.children).toHaveLength(1);
  });
});
