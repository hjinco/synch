/** @jest-environment jsdom */
import { describe, expect, it } from "bun:test";
import { createState, createStatusPlugin } from "./__tests__/status-helpers";

import { t } from "../../i18n";
import {
  getStatusBarIcon,
  getStatusBarStateClass,
  SynchStatusBar,
} from "./status-bar";
import type {
  SynchSyncState,
} from "../contracts";

function expectElementState(
  item: HTMLElement,
  syncState: SynchSyncState,
  percent: number,
): void {
  expect(item.classList).toContain("synch-status-bar");
  expect(item.classList).toContain(getStatusBarStateClass(syncState));
  expect(item.hasAttribute("title")).toBe(false);
  expect(item.getAttribute("aria-label")).toBe(expectedSyncStatusLabel(syncState, percent));
  expect(item.getAttribute("data-synch-sync-state")).toBe(syncState);
  expect(item.getAttribute("data-synch-sync-percent")).toBe(String(percent));
  expect(item.getAttribute("data-synch-storage-warning")).toBe("false");
  expect(item.getAttribute("data-synch-storage-state")).toBe("normal");
  expect(item.children[0].getAttribute("data-icon")).toBe(getStatusBarIcon(syncState));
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
  new SynchStatusBar(plugin, createState(...args)).initialize();
  return plugin;
}

describe("SynchStatusBar", () => {
  it("creates a custom Synch status bar item", () => {
    const plugin = renderStatusBar("syncing", 37);

    expect(plugin.addedStatusBarItems).toHaveLength(1);
    const item = plugin.addedStatusBarItems[0];
    expect(item.textContent).toBe("");
    expect(item.getAttribute("role")).toBe("button");
    expect(item.children).toHaveLength(1);
    expect(item.children[0].classList).toContain("synch-status-bar-icon");
    expect(item.children[0].getAttribute("aria-hidden")).toBe("true");
    expectElementState(item, "syncing", 37);
  });

  it("uses one progress reading per refresh and clears stale warnings", () => {
    const plugin = createStatusPlugin();
    let percent = 10;
    let warning = true;
    const bar = new SynchStatusBar(plugin, {
      getSyncState: () => "syncing",
      getSyncPercent: () => ++percent,
      getStorageDisplayState: () => warning ? "near_limit" : "normal",
    });
    bar.initialize();
    const item = plugin.addedStatusBarItems[0];
    expect(item.getAttribute("data-synch-sync-percent")).toBe("11");
    warning = false;
    bar.refresh();
    expectElementState(item, "syncing", 12);
    expect(item.classList).not.toContain("synch-status-storage-warning");
  });

  it("opens the Synch settings tab when clicked", () => {
    const plugin = renderStatusBar("up_to_date", 100);
    plugin.addedStatusBarItems[0].click();

    expect(plugin.openedSettings).toEqual(["open", "synch"]);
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

  it("shows a storage warning without changing the sync state", () => {
    const plugin = renderStatusBar("up_to_date", 100, { storageUsedBytes: 95, storageLimitBytes: 100 });

    const item = plugin.addedStatusBarItems[0];
    expect(item.classList).toContain("synch-status-up-to-date");
    expect(item.classList).toContain("synch-status-storage-warning");
    expect(item.getAttribute("aria-label")).toBe(t("status.storageAlmostFull"));
    expect(item.getAttribute("data-synch-sync-state")).toBe("up_to_date");
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows when more storage is needed after the quota is exceeded", () => {
    const plugin = renderStatusBar(
      "paused",
      0,
      { storageUsedBytes: 101, storageLimitBytes: 100 },
      "needs_more_storage",
    );

    const item = plugin.addedStatusBarItems[0];
    expect(item.classList).toContain("synch-status-paused");
    expect(item.classList).toContain("synch-status-storage-needs-more");
    expect(item.classList).not.toContain("synch-status-storage-warning");
    expect(item.getAttribute("aria-label")).toBe(t("storage.needsMore"));
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("needs_more_storage");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows plugin update required as an alert state", () => {
    const plugin = renderStatusBar("update_required", 0);

    const item = plugin.addedStatusBarItems[0];
    expect(item.classList).toContain("synch-status-update-required");
    expect(item.getAttribute("aria-label")).toBe(t("plugin.updateRequiredStatus"));
    expect(item.getAttribute("data-synch-sync-state")).toBe("update_required");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows conflict count warning and routes clicks to the conflict pane when conflicts exist", () => {
    const plugin = createStatusPlugin();
    let conflicts = 2;
    let openedConflicts = 0;
    const bar = new SynchStatusBar(plugin, {
      getSyncState: () => "up_to_date",
      getSyncPercent: () => 100,
      getStorageDisplayState: () => "normal",
      getConflictCount: () => conflicts,
      openConflictPane: () => {
        openedConflicts++;
      },
    });
    bar.initialize();

    const item = plugin.addedStatusBarItems[0];
    expect(item.classList).toContain("synch-status-conflicts");
    expect(item.getAttribute("data-synch-conflict-count")).toBe("2");
    expect(item.getAttribute("aria-label")).toBe(t("conflict.count", { count: 2 }));
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
    expect(item.querySelector(".synch-status-bar-count")?.textContent).toBe(
      t("status.conflicts", { count: 2 }),
    );

    item.click();
    expect(openedConflicts).toBe(1);
    expect(plugin.openedSettings).toEqual([]);

    conflicts = 0;
    bar.refresh();
    expect(item.classList).not.toContain("synch-status-conflicts");
    expect(item.getAttribute("data-synch-conflict-count")).toBe("0");
    expect(item.querySelector(".synch-status-bar-count")).toBeNull();
    expect(item.children).toHaveLength(1);
    expect(item.children[0].getAttribute("data-icon")).toBe("check");

    item.click();
    expect(openedConflicts).toBe(1);
    expect(plugin.openedSettings).toEqual(["open", "synch"]);
  });
});
