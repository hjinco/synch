/** @jest-environment jsdom */
import { describe, expect, it } from "bun:test";
import { createState, createStatusPlugin } from "./__tests__/status-helpers";

import { getStorageDisplayState as resolveStorageDisplayState } from "../../adapters/storage-warning";
import { t } from "../../i18n";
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
  return { plugin, root, indicator, item };
}

describe("SynchMobileStatusIndicator", () => {
  it("shows the indicator when sync needs attention", () => {
    const { item } = renderIndicator(createState("attention_needed", 0));

    expect(item.classList).toContain("synch-mobile-status-indicator");
    expect(item.classList).toContain("synch-status-attention-needed");
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.getAttribute("aria-label")).toBe(
      t("sync.status", { label: t("sync.state.attention_needed"), percent: 0 }),
    );
    expect(item.getAttribute("data-synch-sync-state")).toBe("attention_needed");
    expect(item.getAttribute("data-synch-storage-warning")).toBe("false");
    expect(item.getAttribute("data-synch-storage-state")).toBe("normal");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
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
  });

  it("shows when more storage is needed after the quota is exceeded", () => {
    const { item } = renderIndicator(
      createState("paused", 0, { storageUsedBytes: 101, storageLimitBytes: 100 }, "needs_more_storage"),
    );

    expect(item.classList).toContain("synch-status-storage-needs-more");
    expect(item.classList).not.toContain("synch-status-storage-warning");
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.getAttribute("aria-label")).toBe(t("storage.needsMore"));
    expect(item.getAttribute("data-synch-storage-warning")).toBe("true");
    expect(item.getAttribute("data-synch-storage-state")).toBe("needs_more_storage");
  });

  it("shows the indicator when a plugin update is required", () => {
    const { item } = renderIndicator(createState("update_required", 0));

    expect(item.classList).toContain("synch-status-update-required");
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.getAttribute("aria-label")).toBe(t("plugin.updateRequiredStatus"));
    expect(item.getAttribute("data-synch-sync-state")).toBe("update_required");
    expect(item.children[0].getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("hides the indicator for normal states", () => {
    const { item } = renderIndicator(createState("up_to_date", 100));

    expect(item.classList).toContain("synch-mobile-status-indicator-hidden");
    expect(item.getAttribute("data-synch-sync-state")).toBe("up_to_date");
    expect(item.getAttribute("data-synch-sync-percent")).toBe("100");
  });

  it("opens Synch settings when clicked", () => {
    const { item, plugin } = renderIndicator(createState("attention_needed", 0));
    item.click();

    expect(plugin.openedSettings).toEqual(["open", "synch"]);
  });

  it("refreshes classes, attributes, and icon", () => {
    let syncState: SynchSyncState = "up_to_date";
    let storageStatus: SynchStorageStatus | null = null;
    const { root, indicator } = renderIndicator({
      getSyncState: () => syncState,
      getSyncPercent: () => 37,
      getStorageDisplayState: () => resolveStorageDisplayState(storageStatus, false),
    });
    syncState = "attention_needed";
    storageStatus = {
      storageUsedBytes: 95,
      storageLimitBytes: 100,
    };
    indicator.refresh();
    const item = root.children[0];

    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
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
    const { item, indicator } = renderIndicator({
      getSyncState: () => "attention_needed",
      getSyncPercent: () => ++percent,
      getStorageDisplayState: () => storageWarning ? "needs_more_storage" : "normal",
    });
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

  it("shows conflict count when unresolved conflicts exist and opens conflict pane on click", () => {
    let conflicts = 3;
    let openedConflicts = 0;
    const { item, plugin, indicator } = renderIndicator({
      getSyncState: () => "up_to_date",
      getSyncPercent: () => 100,
      getStorageDisplayState: () => "normal",
      getConflictCount: () => conflicts,
      openConflictPane: () => {
        openedConflicts++;
      },
    });

    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(false);
    expect(item.classList).toContain("synch-status-conflicts");
    expect(item.getAttribute("data-synch-conflict-count")).toBe("3");
    expect(item.querySelector(".synch-mobile-status-indicator-count")?.textContent).toBe("3");

    item.click();
    expect(openedConflicts).toBe(1);
    expect(plugin.openedSettings).toEqual([]);

    conflicts = 0;
    indicator.refresh();
    expect(item.classList.contains("synch-mobile-status-indicator-hidden")).toBe(true);
    expect(item.classList).not.toContain("synch-status-conflicts");
    expect(item.querySelector(".synch-mobile-status-indicator-count")).toBeNull();
  });
});
