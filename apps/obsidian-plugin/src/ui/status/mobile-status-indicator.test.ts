/** @jest-environment jsdom */
import { beforeEach, describe, expect, it } from "bun:test";
import { createState, createStatusPlugin, statusCases, storageWarnings } from "./__tests__/status-helpers";

import { getStorageDisplayState } from "../../adapters/storage-warning";
import { t } from "../../i18n";
import { getOpenedMenus, resetObsidianMocks } from "../../test-stubs/obsidian";
import { SynchMobileStatusIndicator } from "./mobile-status-indicator";
import type {
  SynchStorageStatus,
  SynchSyncState,
} from "../contracts";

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

  it.each(statusCases)("shows the expected mobile status for %s", (state, percent, icon, label) => {
    const { item } = renderIndicator(createState(state, percent));
    const hidden = state === "up_to_date" || state === "not_ready";

    expect(item.classList).toContain("synch-mobile-status-indicator");
    expect(item.classList).toContain(`synch-status-${state.replaceAll("_", "-")}`);
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(hidden);
    expect(item.getAttribute("aria-haspopup")).toBe("menu");
    expect(item.getAttribute("data-synch-sync-state")).toBe(state);
    expect(item.getAttribute("data-synch-sync-percent")).toBe(String(percent));
    expect(item.getAttribute("data-synch-storage-warning")).toBe("false");
    expect(item.getAttribute("data-synch-storage-state")).toBe("normal");
    expect(item.getAttribute("aria-label")).toBe(label);
    expect(item.children[0].getAttribute("data-icon")).toBe(icon);
  });

  it.each(storageWarnings)(
    "shows a storage warning at %i%% usage while %s",
    (used, state, warning, className, label) => {
      const { item } = renderIndicator(createState(state, state === "paused" ? 0 : 100, {
        getStorageDisplayState: () => getStorageDisplayState({ storageUsedBytes: used, storageLimitBytes: 100 }),
      }));
      expect(item.classList).not.toContain("synch-mobile-status-indicator-hidden");
      expect(item.classList).not.toContain(`synch-status-${state.replaceAll("_", "-")}`);
      expect(item.getAttribute("aria-label")).toBe(t(label));
      expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
      expect([...item.classList].filter(cls => cls.startsWith("synch-status-storage-"))).toEqual([className]);
      expect(item.getAttribute("data-synch-sync-state")).toBe(state);
      expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
      expect(item.getAttribute("data-synch-storage-state")).toBe(warning);
    },
  );

  it("keeps recording visible while idle and stops only diagnostics from the menu", async () => {
    const { item, state } = renderIndicator(createState("up_to_date", 100, {
      isRecordingSyncLogs: () => true,
    }));
    expect(item.classList).toContain("synch-recording");
    expect(item.classList).not.toContain("synch-mobile-status-indicator-hidden");
    expect(item.getAttribute("aria-label")).toContain(t("diagnostics.recording"));
    item.click();
    await getOpenedMenus()[0]?.items.find(button => button.title === t("diagnostics.stopRecording"))?.click();
    expect(state.setRecordingSyncLogs).toHaveBeenCalledWith(false);
    expect(state.setSyncEnabled).not.toHaveBeenCalled();
  });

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
    const { root, indicator } = renderIndicator(createState("up_to_date", 37, {
      getSyncState: () => syncState,
      getSyncPercent: () => 37,
      getStorageDisplayState: () => getStorageDisplayState(storageStatus),
    }));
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
    const { item, indicator } = renderIndicator(createState("attention_needed", 0, {
      getSyncPercent: () => ++percent,
      getStorageDisplayState: () => storageWarning ? "needs_more_storage" : "normal",
    }));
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
    let warning = false;
    const state = createState("up_to_date", 100, {
      getConflictCount: () => conflictCount,
      getStorageDisplayState: () => warning ? "near_limit" : "normal",
    });
    const { item, plugin, indicator } = renderIndicator(state);

    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.getAttribute("data-synch-conflict-count")).toBe("2");
    expect(item.querySelector(".synch-mobile-status-indicator-badge")?.textContent).toBe("2");
    expect(item.children[0].getAttribute("data-icon")).toBe("git-merge");

    item.click();
    expect(state.openConflictPane).toHaveBeenCalledOnce();
    expect(plugin.openedSettings).toEqual([]);

    warning = true;
    indicator.refresh();
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
    item.click();
    expect(getOpenedMenus()).toHaveLength(1);
    expect(state.openConflictPane).toHaveBeenCalledOnce();

    warning = false;
    conflictCount = 0;
    indicator.refresh();
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(true);
    expect(item.querySelector(".synch-mobile-status-indicator-badge")).toBeNull();
    expect(item.getAttribute("data-synch-conflict-count")).toBe("0");
  });
});
