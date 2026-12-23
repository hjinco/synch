/** @jest-environment jsdom */
import { beforeEach, describe, expect, it } from "bun:test";
import { createState, createStatusPlugin } from "./__tests__/status-helpers";

import { getStorageDisplayState as resolveStorageDisplayState } from "../../adapters/storage-warning";
import { t } from "../../i18n";
import { getOpenedMenus, resetObsidianMocks } from "../../test-stubs/obsidian";
import { getStatusBarIcon, getStatusBarStateClass } from "./status-bar";
import { SynchMobileStatusIndicator } from "./mobile-status-indicator";
import type { SynchStorageStatus, SynchSyncState } from "../contracts";

function renderIndicator(state: ReturnType<typeof createState>) {
  const plugin = createStatusPlugin();
  const root = createEl("div");
  const indicator = new SynchMobileStatusIndicator(plugin, state, root);
  indicator.initialize();
  const item = root.firstElementChild;
  if (!(item instanceof HTMLButtonElement)) throw new Error("Missing mobile status button");
  return { plugin, root, indicator, item, state };
}

describe("SynchMobileStatusIndicator", () => {
  beforeEach(resetObsidianMocks);

  it.each([
    ["offline", 0],
    ["reconnecting", 0],
    ["paused", 0],
    ["syncing", 42],
    ["reconciling", 100],
    ["pending", 100],
    ["attention_needed", 0],
    ["update_required", 0],
  ] satisfies Array<[SynchSyncState, number]>)(
    "shows the indicator with matching icon and class during %s",
    (syncState, percent) => {
      const { item } = renderIndicator(createState(syncState, percent));

      expect(item.classList).toContain("synch-mobile-status-indicator");
      expect(item.classList).toContain(getStatusBarStateClass(syncState));
      expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
      expect(item.getAttribute("aria-haspopup")).toBe("menu");
      expect(item.getAttribute("data-synch-sync-state")).toBe(syncState);
      expect(item.getAttribute("data-synch-storage-warning")).toBe("false");
      expect(item.getAttribute("data-synch-storage-state")).toBe("normal");
      expect(item.children[0].getAttribute("data-icon")).toBe(getStatusBarIcon(syncState));
    },
  );

  it("shows approaching storage warnings at 80 percent usage", () => {
    const { item } = renderIndicator(
      createState("up_to_date", 100, { storageUsedBytes: 80, storageLimitBytes: 100 }),
    );

    expect(item.classList).toContain("synch-status-storage-approaching");
    expect(item.classList).not.toContain("synch-status-storage-warning");
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.getAttribute("aria-label")).toBe(t("status.storageApproachingLimit"));
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("approaching_limit");
  });

  it("shows storage warnings even when sync is up to date", () => {
    const { item } = renderIndicator(
      createState("up_to_date", 100, { storageUsedBytes: 95, storageLimitBytes: 100 }),
    );

    expect(item.classList).toContain("synch-status-storage-warning");
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.getAttribute("aria-label")).toBe(t("status.storageAlmostFull"));
    expect(item.getAttribute("data-synch-sync-state")).toBe("up_to_date");
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("near_limit");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("shows when more storage is needed after the quota is exceeded", () => {
    const { item } = renderIndicator(
      createState(
        "paused",
        0,
        { storageUsedBytes: 101, storageLimitBytes: 100 },
        "needs_more_storage",
      ),
    );

    expect(item.classList).toContain("synch-status-storage-needs-more");
    expect(item.classList).not.toContain("synch-status-storage-warning");
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.getAttribute("aria-label")).toBe(t("storage.needsMore"));
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("needs_more_storage");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
  });

  it.each([
    ["up_to_date", 100],
    ["not_ready", 0],
  ] satisfies Array<[SynchSyncState, number]>)(
    "hides the indicator for %s with normal storage",
    (syncState, percent) => {
      const { item } = renderIndicator(createState(syncState, percent));

      expect(item.classList).toContain("synch-mobile-status-indicator-hidden");
      expect(item.getAttribute("data-synch-sync-state")).toBe(syncState);
      expect(item.getAttribute("data-synch-sync-percent")).toBe(String(percent));
    },
  );

  it("opens the native status menu when tapped", async () => {
    const { item, plugin, state } = renderIndicator(createState("offline", 0));
    item.click();

    const menus = getOpenedMenus();
    expect(menus).toHaveLength(1);
    const menu = menus[0]!;
    expect(menu.items[0]?.disabled).toBe(true);
    expect(menu.items[0]?.icon).toBe("wifi-off");

    await menu.items[2]!.click();
    expect(state.syncNow).toHaveBeenCalledTimes(1);
    await menu.items[3]!.click();
    expect(state.openSyncLogs).toHaveBeenCalledTimes(1);
    await menu.items[6]!.click();
    expect(plugin.openedSettings).toEqual(["open", "synch"]);
  });

  it("refreshes classes, attributes, and icon across state transitions", () => {
    let syncState: SynchSyncState = "up_to_date";
    let storageStatus: SynchStorageStatus | null = null;
    const { root, indicator } = renderIndicator(
      createState("up_to_date", 37, null, undefined, {
        getSyncState: () => syncState,
        getSyncPercent: () => 37,
        getStorageDisplayState: () => resolveStorageDisplayState(storageStatus, false),
      }),
    );
    const item = root.children[0];
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(true);

    syncState = "offline";
    indicator.refresh();
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.classList).toContain("synch-status-offline");
    expect(item.children[0].getAttribute("data-icon")).toBe("wifi-off");

    syncState = "attention_needed";
    storageStatus = {
      storageUsedBytes: 95,
      storageLimitBytes: 100,
    };
    indicator.refresh();

    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.classList).not.toContain("synch-status-offline");
    expect(item.classList).toContain("synch-status-storage-warning");
    expect(item.getAttribute("data-synch-sync-state")).toBe("attention_needed");
    expect(item.getAttribute("data-synch-sync-percent")).toBe("37");
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("near_limit");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("uses one progress reading per refresh and restores the alert after a storage warning", () => {
    let percent = 0;
    let storageWarning = false;
    const { item, indicator } = renderIndicator(
      createState("attention_needed", 0, null, undefined, {
        getSyncPercent: () => ++percent,
        getStorageDisplayState: () => (storageWarning ? "needs_more_storage" : "normal"),
      }),
    );
    expect(item.getAttribute("data-synch-sync-percent")).toBe("1");
    storageWarning = true;
    indicator.refresh();
    expect(item.classList).not.toContain("synch-status-attention-needed");
    expect(item.getAttribute("aria-label")).toBe(t("storage.needsMore"));
    storageWarning = false;
    indicator.refresh();
    expect(item.classList).not.toContain("synch-status-storage-needs-more");
    expect(item.classList).toContain("synch-status-attention-needed");
    expect(item.getAttribute("data-synch-sync-percent")).toBe("3");
  });

  it("removes the indicator on plugin cleanup", () => {
    const { item, plugin, root } = renderIndicator(createState("attention_needed", 0));
    plugin.cleanupCallbacks[0]();

    expect(root.contains(item)).toBe(false);
  });

  it("shows a conflict count badge, opens conflict view on click, and hides at zero", () => {
    let conflictCount = 2;
    let openedConflicts = 0;
    const { item, plugin, indicator } = renderIndicator({
      ...createState("up_to_date", 100),
      getConflictCount: () => conflictCount,
      openConflictPane: () => {
        openedConflicts += 1;
      },
    });

    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.classList).toContain("synch-status-conflicts");
    expect(item.getAttribute("data-synch-conflict-count")).toBe("2");
    expect(item.querySelector(".synch-mobile-status-indicator-badge")?.textContent).toBe("2");
    expect(item.children[0].getAttribute("data-icon")).toBe("git-merge");

    item.click();
    expect(openedConflicts).toBe(1);
    expect(plugin.openedSettings).toEqual([]);

    conflictCount = 0;
    indicator.refresh();
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(true);
    expect(item.classList).not.toContain("synch-status-conflicts");
    expect(item.querySelector(".synch-mobile-status-indicator-badge")).toBeNull();
    expect(item.getAttribute("data-synch-conflict-count")).toBe("0");
  });
});
