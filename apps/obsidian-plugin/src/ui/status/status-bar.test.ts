/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { createState, createStatusPlugin } from "./__tests__/status-helpers";

import { t } from "../../i18n";
import { getNotices, getOpenedMenus, resetObsidianMocks } from "../../test-stubs/obsidian";
import { getStatusBarIcon, getStatusBarStateClass, SynchStatusBar } from "./status-bar";
import type { SynchSyncState } from "../contracts";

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

function expectElementState(item: HTMLElement, syncState: SynchSyncState, percent: number): void {
  const button = getStatusButton(item);
  const icon = getStatusIcon(item);

  expect(item.classList).toContain("synch-status-bar");
  expect(item.classList).toContain(getStatusBarStateClass(syncState));
  expect(item.hasAttribute("role")).toBe(false);
  expect(item.hasAttribute("title")).toBe(false);
  expect(button.type).toBe("button");
  expect(button.getAttribute("type")).toBe("button");
  expect(button.hasAttribute("title")).toBe(false);
  expect(button.getAttribute("aria-label")).toBe(expectedSyncStatusLabel(syncState, percent));
  expect(item.getAttribute("data-synch-sync-state")).toBe(syncState);
  expect(item.getAttribute("data-synch-sync-percent")).toBe(String(percent));
  expect(item.getAttribute("data-synch-storage-warning")).toBe("false");
  expect(item.getAttribute("data-synch-storage-state")).toBe("normal");
  expect(icon.getAttribute("data-icon")).toBe(getStatusBarIcon(syncState));
}

function expectedSyncStatusLabel(syncState: SynchSyncState, percent: number): string {
  if (syncState === "update_required") {
    return t("plugin.updateRequiredStatus");
  }

  if (syncState === "paused") {
    return t("sync.state.paused");
  }

  if (syncState === "reconciling") {
    return t("sync.state.reconciling");
  }

  return t("sync.status", {
    label: t(`sync.state.${syncState}`),
    percent,
  });
}

function renderStatusBar(...args: Parameters<typeof createState>) {
  const plugin = createStatusPlugin();
  const state = createState(...args);
  new SynchStatusBar(plugin, state).initialize();
  return Object.assign(plugin, { state });
}

describe("SynchStatusBar", () => {
  beforeEach(resetObsidianMocks);

  it("creates a custom Synch status bar item with a native button", () => {
    const plugin = renderStatusBar("syncing", 37);

    expect(plugin.addedStatusBarItems).toHaveLength(1);
    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const icon = getStatusIcon(item);

    expect(item.textContent).toBe("");
    expect(item.hasAttribute("role")).toBe(false);
    expect(button.getAttribute("aria-haspopup")).toBe("menu");
    expect(item.children).toHaveLength(1);
    expect(button.classList).toContain("synch-status-bar-button");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.children).toHaveLength(1);
    expect(icon.classList).toContain("synch-status-bar-icon");
    expect(icon.getAttribute("aria-hidden")).toBe("true");
    expectElementState(item, "syncing", 37);
  });

  it("uses one progress reading per refresh and clears stale warnings", () => {
    const plugin = createStatusPlugin();
    let percent = 10;
    let warning = true;
    const bar = new SynchStatusBar(
      plugin,
      createState("syncing", 10, null, undefined, {
        getSyncPercent: () => ++percent,
        getStorageDisplayState: () => (warning ? "near_limit" : "normal"),
      }),
    );
    bar.initialize();
    const item = plugin.addedStatusBarItems[0];
    expect(item.getAttribute("data-synch-sync-percent")).toBe("11");
    warning = false;
    bar.refresh();
    expectElementState(item, "syncing", 12);
    expect(item.classList).not.toContain("synch-status-storage-warning");
  });

  it("opens a native status menu on click with status header and all six actions", async () => {
    const plugin = renderStatusBar("syncing", 64, null, undefined, {
      getSyncProgress: () => ({
        direction: "pull",
        completedEntries: 8,
        totalEntries: 12,
        totalKnown: true,
      }),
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

  it.each(["Enter", " "])("opens the native status menu on %j keydown", (key) => {
    const plugin = renderStatusBar("up_to_date", 100);
    const event = new KeyboardEvent("keydown", { key, cancelable: true });
    getStatusButton(plugin.addedStatusBarItems[0]).dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(getOpenedMenus()).toHaveLength(1);
  });

  it("ignores unrelated keys on keydown", () => {
    const plugin = renderStatusBar("up_to_date", 100);
    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    getStatusButton(plugin.addedStatusBarItems[0]).dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(getOpenedMenus()).toHaveLength(0);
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
    const plugin = renderStatusBar("not_ready", 0, null, undefined, {
      isSyncEnabled: () => true,
      hasConnectedRemoteVault: () => false,
    });
    getStatusButton(plugin.addedStatusBarItems[0]).click();

    const menu = getOpenedMenus()[0]!;
    expect(menu.items[2]?.disabled).toBe(true);
  });

  it("shows a notice if pausing sync fails from the status menu", async () => {
    const plugin = renderStatusBar("up_to_date", 100, null, undefined, {
      setSyncEnabled: vi.fn(async () => {
        throw new Error("disk full");
      }),
    });
    getStatusButton(plugin.addedStatusBarItems[0]).click();

    await getOpenedMenus()[0]!.items[1]!.click();
    await Promise.resolve();
    expect(getNotices().map((notice) => notice.message)).toContain(t("sync.pauseSaveFailed"));
  });

  it.each([
    ["not_ready", 0],
    ["paused", 0],
    ["pending", 100],
    ["reconciling", 100],
    ["offline", 0],
    ["reconnecting", 0],
    ["up_to_date", 100],
    ["attention_needed", 0],
  ] satisfies Array<[SynchSyncState, number]>)(
    "maps %s to status bar attributes and classes",
    (syncState, percent) => {
      const plugin = renderStatusBar(syncState, percent);

      expect(plugin.addedStatusBarItems).toHaveLength(1);
      expectElementState(plugin.addedStatusBarItems[0], syncState, percent);
    },
  );

  it("shows an approaching storage warning at 80 percent usage", () => {
    const plugin = renderStatusBar("up_to_date", 100, {
      storageUsedBytes: 80,
      storageLimitBytes: 100,
    });

    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const icon = getStatusIcon(item);
    expect(item.classList).toContain("synch-status-up-to-date");
    expect(item.classList).toContain("synch-status-storage-approaching");
    expect(item.classList).not.toContain("synch-status-storage-warning");
    expect(button.getAttribute("aria-label")).toBe(t("status.storageApproachingLimit"));
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("approaching_limit");
    expect(icon.getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows a storage warning without changing the sync state", () => {
    const plugin = renderStatusBar("up_to_date", 100, {
      storageUsedBytes: 95,
      storageLimitBytes: 100,
    });

    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const icon = getStatusIcon(item);
    expect(item.classList).toContain("synch-status-up-to-date");
    expect(item.classList).toContain("synch-status-storage-warning");
    expect(button.getAttribute("aria-label")).toBe(t("status.storageAlmostFull"));
    expect(item.getAttribute("data-synch-sync-state")).toBe("up_to_date");
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(icon.getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows when more storage is needed after the quota is exceeded", () => {
    const plugin = renderStatusBar(
      "paused",
      0,
      { storageUsedBytes: 101, storageLimitBytes: 100 },
      "needs_more_storage",
    );

    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const icon = getStatusIcon(item);
    expect(item.classList).toContain("synch-status-paused");
    expect(item.classList).toContain("synch-status-storage-needs-more");
    expect(item.classList).not.toContain("synch-status-storage-warning");
    expect(button.getAttribute("aria-label")).toBe(t("storage.needsMore"));
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("needs_more_storage");
    expect(icon.getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows plugin update required as an alert state", () => {
    const plugin = renderStatusBar("update_required", 0);

    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const icon = getStatusIcon(item);
    expect(item.classList).toContain("synch-status-update-required");
    expect(button.getAttribute("aria-label")).toBe(t("plugin.updateRequiredStatus"));
    expect(item.getAttribute("data-synch-sync-state")).toBe("update_required");
    expect(icon.getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("displays a clickable conflict count badge and clears it at zero", () => {
    const plugin = createStatusPlugin();
    let conflictCount = 3;
    let openedConflicts = 0;
    const bar = new SynchStatusBar(plugin, {
      ...createState("up_to_date", 100),
      getConflictCount: () => conflictCount,
      openConflictPane: () => {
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

  it("opens conflict view from the native conflict badge while keeping the native status menu on the status button", () => {
    const plugin = createStatusPlugin();
    let conflicts = 2;
    let openedConflicts = 0;
    const bar = new SynchStatusBar(plugin, {
      ...createState("up_to_date", 100),
      getConflictCount: () => conflicts,
      openConflictPane: () => {
        openedConflicts++;
      },
    });
    bar.initialize();

    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const badge = item.querySelector<HTMLButtonElement>("button.synch-status-bar-conflicts");
    expect(badge).not.toBeNull();
    expect(badge?.type).toBe("button");
    expect(item.classList).toContain("synch-status-conflicts");
    expect(item.getAttribute("data-synch-conflict-count")).toBe("2");
    expect(badge?.textContent).toBe(t("status.conflicts", { count: 2 }));

    badge?.click();
    expect(openedConflicts).toBe(1);
    expect(getOpenedMenus()).toHaveLength(0);

    button.click();
    expect(getOpenedMenus()).toHaveLength(1);

    conflicts = 0;
    bar.refresh();
    expect(item.classList).not.toContain("synch-status-conflicts");
    expect(item.getAttribute("data-synch-conflict-count")).toBe("0");
    expect(item.querySelector(".synch-status-bar-conflicts")).toBeNull();
    expect(item.children).toHaveLength(1);
    expect(getStatusIcon(item).getAttribute("data-icon")).toBe("check");
  });
});
