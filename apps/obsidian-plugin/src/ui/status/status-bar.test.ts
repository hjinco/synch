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

function expectElementState(
  item: HTMLElement,
  syncState: SynchSyncState,
  percent: number,
): void {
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
  new SynchStatusBar(plugin, createState(...args)).initialize();
  return plugin;
}

describe("SynchStatusBar", () => {
  it("creates a custom Synch status bar item with a native button", () => {
    const plugin = renderStatusBar("syncing", 37);

    expect(plugin.addedStatusBarItems).toHaveLength(1);
    const item = plugin.addedStatusBarItems[0];
    const button = getStatusButton(item);
    const icon = getStatusIcon(item);

    expect(item.textContent).toBe("");
    expect(item.hasAttribute("role")).toBe(false);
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

  it("opens the Synch settings tab when the status bar button is activated", () => {
    const plugin = renderStatusBar("up_to_date", 100);
    const button = getStatusButton(plugin.addedStatusBarItems[0]);
    button.click();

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
});
