import { getStorageDisplayState } from "../../../adapters/storage-warning";
import { createMockPlugin } from "../../../test-stubs/obsidian";
import { createObsidianElement } from "../../../test-support/obsidian-dom";
import type { SynchStorageDisplayState, SynchStorageStatus, SynchSyncState } from "../../contracts";
import type { SynchStatusBarState } from "../status-bar";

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
      const item = createObsidianElement("div");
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
  storage: SynchStorageStatus | null = null, display?: SynchStorageDisplayState,
): SynchStatusBarState {
  return {
    getSyncState: () => syncState,
    getSyncPercent: () => percent,
    getStorageDisplayState: () => display ?? getStorageDisplayState(storage, false),
  };
}
