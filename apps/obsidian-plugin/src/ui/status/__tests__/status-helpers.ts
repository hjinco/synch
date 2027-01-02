import { vi } from "bun:test";
import { createMockPlugin } from "../../../test-stubs/obsidian";
import type { SynchSyncState } from "../../contracts";
import type { SynchStatusBarController } from "../status-bar";

export const statusCases = [
  ["not_ready", 0, "circle", "not ready 0%"],
  ["paused", 0, "pause", "paused"],
  ["server_paused", 0, "triangle-alert", "Paused for server repair. Your local edits are preserved."],
  ["pending", 100, "clock", "waiting to sync 100%"],
  ["reconciling", 100, "loader", "checking for changes"],
  ["syncing", 42, "loader", "syncing 42%"],
  ["offline", 0, "wifi-off", "offline 0%"],
  ["reconnecting", 0, "loader", "reconnecting 0%"],
  ["up_to_date", 100, "check", "up to date 100%"],
  ["attention_needed", 0, "triangle-alert", "attention needed 0%"],
  ["update_required", 0, "triangle-alert", "Update required."],
] satisfies Array<[SynchSyncState, number, string, string]>;

export const storageWarnings = [
  [80, "up_to_date", "approaching_limit", "synch-status-storage-approaching", "status.storageApproachingLimit"],
  [95, "up_to_date", "near_limit", "synch-status-storage-warning", "status.storageAlmostFull"],
  [101, "paused", "needs_more_storage", "synch-status-storage-needs-more", "storage.needsMore"],
] as const;

export function createStatusPlugin() {
  const addedStatusBarItems: HTMLElement[] = [];
  const cleanupCallbacks: Array<() => void> = [];
  const openedSettings: string[] = [];
  const plugin = createMockPlugin();
  plugin.manifest.id = "synch";
  Object.assign(plugin.app, {
    setting: {
      open: () => openedSettings.push("open"),
      openTabById: (id: string) => openedSettings.push(id),
    },
  });
  return Object.assign(plugin, {
    addedStatusBarItems, cleanupCallbacks, openedSettings,
    addStatusBarItem: () => {
      const item = createEl("div");
      addedStatusBarItems.push(item);
      return item;
    },
    register: (callback: () => void) => cleanupCallbacks.push(callback),
    registerDomEvent: (element: HTMLElement, type: string, callback: EventListener) =>
      element.addEventListener(type, callback),
  });
}

export function createState(
  syncState: SynchSyncState, percent: number,
  overrides: Partial<SynchStatusBarController> = {},
): SynchStatusBarController {
  return {
    getSyncState: () => syncState,
    getSyncPercent: () => percent,
    getConflictCount: () => 0,
    getStorageDisplayState: () => "normal",
    hasStorageQuotaIssue: () => false,
    isSyncEnabled: () => syncState !== "paused",
    hasConnectedRemoteVault: () => syncState !== "not_ready",
    setSyncEnabled: vi.fn(async () => {}),
    syncNow: vi.fn(async () => {}),
    isRecordingSyncLogs: () => false,
    setRecordingSyncLogs: vi.fn(),
    openSyncLogs: vi.fn(),
    openDeletedFiles: vi.fn(),
    openConflictPane: vi.fn(async () => {}),
    ...overrides,
  };
}
