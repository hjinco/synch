import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { App, Setting, WorkspaceLeaf } from "obsidian";
import type { VaultKeyRequest } from "@synch/sync-client/remote";

import { t } from "../i18n";
import {
  findLatestButton,
  getCreatedElements,
  getOpenModals,
  getToggleComponents,
  resetObsidianMocks,
} from "../test-stubs/obsidian";
import { LiveRegionAnnouncer } from "./live-region";
import { SynchConflictView, type ConflictViewController } from "./conflicts/conflict-view";
import {
  SynchVersionHistoryView,
  type VersionHistoryViewController,
  type VersionHistoryViewState,
} from "./version-history/version-history-view";
import { DeletedFilesModal } from "./settings/modals/deleted-files-modal";
import { ConnectVaultModal } from "./remote-vault/connect-vault-modal";
import type { ConnectVaultFlow, ConnectableVault } from "./remote-vault/connect-vault-flow";
import { SyncLogsModal } from "./settings/sync-logs-modal";
import {
  populateStorageStatusSetting,
  populateSyncStatusSetting,
} from "./settings/sections/sync-status";
import type { SynchSettingsController } from "./settings/controller";
import type {
  SynchConflictFile,
  SynchStorageDisplayState,
  SynchStorageStatus,
  SynchSyncState,
} from "./contracts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");

function stubNavigator(value: unknown): void {
  Object.defineProperty(globalThis, "navigator", {
    value,
    configurable: true,
    writable: true,
  });
}

function restoreNavigator(): void {
  if (originalNavigatorDescriptor) {
    Object.defineProperty(globalThis, "navigator", originalNavigatorDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "navigator");
  }
}

function getLiveRegions(politeness?: "polite" | "assertive") {
  return getCreatedElements().filter((element) => {
    if (!element.classes.includes("synch-sr-only")) {
      return false;
    }
    if (!politeness) {
      return true;
    }
    return element.attributes["aria-live"] === politeness;
  });
}

function getLatestLiveRegionText(politeness: "polite" | "assertive"): string {
  return getLiveRegions(politeness).at(-1)?.text ?? "";
}

describe("LiveRegionAnnouncer", () => {
  beforeEach(resetObsidianMocks);
  afterEach(() => {
    restoreNavigator();
    resetObsidianMocks();
  });

  it("mounts visually hidden polite and assertive live regions with ARIA attributes", () => {
    const host = new Setting({} as HTMLElement).settingEl;
    const announcer = new LiveRegionAnnouncer(host);

    const polite = getLiveRegions("polite");
    const assertive = getLiveRegions("assertive");
    expect(polite).toHaveLength(1);
    expect(assertive).toHaveLength(1);
    expect(polite[0]?.attributes).toEqual({
      role: "status",
      "aria-live": "polite",
      "aria-atomic": "true",
    });
    expect(assertive[0]?.attributes).toEqual({
      role: "alert",
      "aria-live": "assertive",
      "aria-atomic": "true",
    });

    announcer.destroy();
    expect(getLiveRegions()).toHaveLength(0);
  });

  it("persists outside sibling containers cleared with empty() and deduplicates consecutive messages", () => {
    const host = new Setting({} as HTMLElement).settingEl;
    const content = host.createDiv();
    const announcer = new LiveRegionAnnouncer(host);

    announcer.polite("Loading...");
    content.empty();
    expect(getLatestLiveRegionText("polite")).toBe("Loading...");

    // Blank and duplicate messages do not trigger extra updates.
    announcer.polite("   ");
    announcer.polite("Loading...");
    expect(getLatestLiveRegionText("polite")).toBe("Loading...");

    // Polite and assertive channels track state independently.
    announcer.assertive("Load failed");
    expect(getLatestLiveRegionText("polite")).toBe("Loading...");
    expect(getLatestLiveRegionText("assertive")).toBe("Load failed");

    announcer.destroy();
    announcer.polite("After destroy");
    expect(getLiveRegions()).toHaveLength(0);
  });

  it("clears and re-sets text on explicit repeat announcements and cancels pending timers on destroy", async () => {
    const host = new Setting({} as HTMLElement).settingEl;
    const announcer = new LiveRegionAnnouncer(host);

    announcer.polite("Copied", { repeat: true });
    expect(getLatestLiveRegionText("polite")).toBe("Copied");

    announcer.polite("Copied", { repeat: true });
    expect(getLatestLiveRegionText("polite")).toBe("");
    await wait(70);
    expect(getLatestLiveRegionText("polite")).toBe("Copied");

    // Cancels pending timer if destroyed before it fires.
    announcer.polite("Copied", { repeat: true });
    expect(getLatestLiveRegionText("polite")).toBe("");
    announcer.destroy();
    await wait(70);
    expect(getLiveRegions()).toHaveLength(0);
  });
});

describe("live region announcements across plugin surfaces", () => {
  beforeEach(resetObsidianMocks);
  afterEach(() => {
    restoreNavigator();
    resetObsidianMocks();
  });

  it("announces loading, count, empty, and error states in SynchConflictView and cleans up on close", async () => {
    let resolveList!: (items: SynchConflictFile[]) => void;
    const conflict: SynchConflictFile = {
      originalPath: "note.md",
      copyPath: "note.sync-conflict-20260424-001419.md",
      originalExists: true,
      originalSize: 10,
      copySize: 20,
      modifiedAt: 1,
    };
    const listConflicts = vi.fn(
      () =>
        new Promise<SynchConflictFile[]>((resolve) => {
          resolveList = resolve;
        }),
    );
    const controller: ConflictViewController = {
      listConflicts,
      previewConflict: vi.fn(),
      resolveConflict: vi.fn(),
      hideConflict: vi.fn(),
    };
    const view = new SynchConflictView(new WorkspaceLeaf(), controller);

    const openPromise = view.onOpen();
    expect(getLatestLiveRegionText("polite")).toBe(t("conflict.loading"));

    resolveList([conflict]);
    await openPromise;
    expect(getLatestLiveRegionText("polite")).toBe(t("conflict.count", { count: 1 }));

    listConflicts.mockImplementationOnce(async () => []);
    await view.refresh();
    expect(getLatestLiveRegionText("polite")).toBe(t("conflict.empty"));

    listConflicts.mockImplementationOnce(async () => {
      throw new Error("Could not read conflicts");
    });
    await view.refresh();
    expect(getLatestLiveRegionText("assertive")).toBe("Could not read conflicts");

    await view.onClose();
    expect(getLiveRegions()).toHaveLength(0);
  });

  it("announces loading, status, dirty warning, empty, and load error states in SynchVersionHistoryView", async () => {
    let resolvePage!: (state: VersionHistoryViewState) => void;
    const listActiveFileVersions = vi.fn(
      () =>
        new Promise<VersionHistoryViewState>((resolve) => {
          resolvePage = resolve;
        }),
    );
    const controller: VersionHistoryViewController = {
      listActiveFileVersions,
      previewActiveFileVersion: vi.fn(),
      restoreActiveFileVersion: vi.fn(),
    };
    const view = new SynchVersionHistoryView(new WorkspaceLeaf(), controller);

    const openPromise = view.onOpen();
    expect(getLatestLiveRegionText("polite")).toBe(t("version.loadingHistory"));

    resolvePage({
      status: "ready",
      path: "notes/test.md",
      dirty: true,
      versions: [],
      hasMore: false,
      nextBefore: null,
    });
    await openPromise;
    expect(getLatestLiveRegionText("assertive")).toBe(t("version.dirty"));
    expect(getLatestLiveRegionText("polite")).toBe(t("version.empty"));

    listActiveFileVersions.mockImplementationOnce(async () => ({
      status: "no_active_file",
      message: t("version.openSyncedFile"),
    }));
    await view.refresh();
    expect(getLatestLiveRegionText("polite")).toBe(t("version.openSyncedFile"));

    listActiveFileVersions.mockImplementationOnce(async () => {
      throw new Error("History request failed");
    });
    await view.refresh();
    expect(getLatestLiveRegionText("assertive")).toBe("History request failed");

    await view.onClose();
    expect(getLiveRegions()).toHaveLength(0);
  });

  it("announces loading, empty, load error, and restore errors in DeletedFilesModal", async () => {
    const deletedFile = {
      entryId: "entry-1",
      path: "notes/deleted.md",
      revision: 3,
      deletedAt: 1_700_000_000_000,
    };
    let resolveList!: (page: {
      files: (typeof deletedFile)[];
      hasMore: boolean;
      nextBefore: null;
    }) => void;
    const listDeletedFiles = vi.fn(
      () =>
        new Promise<{ files: (typeof deletedFile)[]; hasMore: boolean; nextBefore: null }>(
          (resolve) => {
            resolveList = resolve;
          },
        ),
    );
    const restoreDeletedFiles = vi.fn(async () => ({
      restored: 0,
      failures: [{ entryId: "entry-1", message: "Path already exists" }],
    }));

    const modal = new DeletedFilesModal(new App(), {
      listDeletedFiles,
      previewDeletedFile: vi.fn(),
      restoreDeletedFiles,
      purgeDeletedFiles: vi.fn(),
    });
    modal.open();
    expect(getLatestLiveRegionText("polite")).toBe(t("deleted.loading"));

    resolveList({ files: [deletedFile], hasMore: false, nextBefore: null });
    await tick();

    // Select the file and trigger restore so restoreErrors are rendered and announced assertively.
    const toggles = getToggleComponents();
    await toggles.at(-1)?.change(true);
    listDeletedFiles.mockImplementationOnce(async () => ({
      files: [],
      hasMore: false,
      nextBefore: null,
    }));
    await findLatestButton(t("deleted.restoreSelectedCount", { count: 1 }))?.click();
    await tick();
    expect(getLatestLiveRegionText("assertive")).toContain(
      "notes/deleted.md — Path already exists",
    );
    expect(getLatestLiveRegionText("polite")).toBe(t("deleted.empty"));

    // Refresh with a load error.
    listDeletedFiles.mockImplementationOnce(async () => {
      throw new Error("Server unreachable");
    });
    await findLatestButton(t("refresh"))?.click();
    await tick();
    expect(getLatestLiveRegionText("assertive")).toBe("Server unreachable");

    modal.close();
    expect(getLiveRegions()).toHaveLength(0);
  });

  it("announces clipboard copy success and failure in ConnectVaultModal without duplicating role=alert", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    stubNavigator({ clipboard: { writeText } });

    const item: ConnectableVault = {
      vault: {
        id: "vault",
        name: "Team notes",
        personal: false,
        canManage: false,
        status: "pending_key",
        shared: true,
        members: [],
      },
      organizationName: "Team",
      sharingEnabled: true,
      hasOtherAdmin: false,
    };
    const request = { status: "pending", expiresAt: Date.now() + 60_000 } as VaultKeyRequest;
    const flow = {
      assertCurrentAccount: vi.fn(),
      list: vi.fn(async () => [item]),
      blockingReason: vi.fn(async (): Promise<string | null> => null),
      needsMergeWarning: vi.fn(async () => false),
      localRequest: vi.fn(async (): Promise<VaultKeyRequest | null> => request),
      verificationCode: vi.fn(async () => "ABCD-1234"),
      request: vi.fn(async () => {}),
      connect: vi.fn(async () => {}),
    };

    const modal = new ConnectVaultModal(new App(), flow as unknown as ConnectVaultFlow, null);
    modal.open();
    await tick();
    await findLatestButton("Team notes")?.click();
    await tick();

    await findLatestButton(t("vault.copyCode"))?.click();
    expect(writeText).toHaveBeenCalledWith("ABCD-1234");
    expect(getLatestLiveRegionText("polite")).toBe(t("vault.codeCopied"));

    // Existing inline error element preserves role="alert" without duplicating copy errors.
    const inlineErrorEl = getCreatedElements().find((el) =>
      el.classes.includes("synch-modal-error"),
    );
    expect(inlineErrorEl?.attributes.role).toBe("alert");
    expect(inlineErrorEl?.text).toBe("");

    // Simulate clipboard failure.
    writeText.mockImplementationOnce(async () => {
      throw new Error("Clipboard denied");
    });
    await findLatestButton(t("vault.copyCode"))?.click();
    expect(getLatestLiveRegionText("assertive")).toBe(t("vault.codeCopyFailed"));
    expect(inlineErrorEl?.text).toBe("");

    getOpenModals().at(-1)?.close();
    expect(getLiveRegions()).toHaveLength(0);
  });

  it("announces empty, clear, and copy states in SyncLogsModal", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    stubNavigator({ clipboard: { writeText } });
    let snapshot = {
      count: 1,
      text: "2026-12-22 INFO synced",
      records: [
        {
          timestamp: "2026-12-22T00:00:00.000Z",
          level: "info" as const,
          event: "sync_completed",
          details: {},
        },
      ],
    };
    const listeners = new Set<() => void>();
    const clearSyncLogs = vi.fn(async () => {
      snapshot = { count: 0, text: "", records: [] };
      for (const listener of listeners) {
        listener();
      }
    });
    const modal = new SyncLogsModal(new App(), {
      getSyncLogs: () => snapshot,
      clearSyncLogs,
      subscribeSyncLogs: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });

    modal.open();
    await findLatestButton(t("diagnostics.copy"))?.click();
    expect(getLatestLiveRegionText("polite")).toBe(t("diagnostics.copied"));

    await findLatestButton(t("diagnostics.clear"))?.click();
    expect(getLatestLiveRegionText("polite")).toBe(t("diagnostics.cleared"));

    modal.close();
    expect(getLiveRegions()).toHaveLength(0);
  });

  it("announces sync and storage state transitions politely without flooding on progress ticks", () => {
    let syncState: SynchSyncState = "syncing";
    let syncPercent = 10;
    let completedEntries = 10;
    let storageStatus: SynchStorageStatus | null = {
      storageUsedBytes: 10,
      storageLimitBytes: 100,
    };
    let storageDisplayState: SynchStorageDisplayState = "normal";

    const controller = {
      getSyncState: () => syncState,
      getSyncPercent: () => syncPercent,
      getSyncProgress: () => ({ completedEntries, totalEntries: 100 }),
      hasUnsavedPause: () => false,
      isPendingInitialSync: () => false,
      hasConnectedRemoteVault: () => true,
      isSyncEnabled: () => true,
      getSyncIntervalMs: () => 0,
      listBlockedSyncFiles: async () => [],
      getStorageStatus: () => storageStatus,
      getStorageDisplayState: () => storageDisplayState,
      getApiBaseUrl: () => "https://api.synch.run",
      getOrganizationRole: () => "owner",
      getSubscriptionStatus: () => ({ state: "idle" }),
      ensureSubscriptionStatusCheck: vi.fn(async () => {}),
      openUpgradePage: vi.fn(),
      openBillingManagementPage: vi.fn(),
    } as unknown as SynchSettingsController;

    const syncSetting = new Setting({} as HTMLElement);
    const syncControls = populateSyncStatusSetting(syncSetting, controller);
    const storageSetting = new Setting({} as HTMLElement);
    const storageControls = populateStorageStatusSetting(
      storageSetting,
      new App(),
      controller,
      () => {},
    );

    const [syncPolite, storagePolite] = getLiveRegions("polite");
    expect(syncPolite?.text).toBe("");
    expect(storagePolite?.text).toBe("");

    // Rapid progress ticks within the same state do not announce.
    for (const next of [20, 40, 75]) {
      syncPercent = next;
      completedEntries = next;
      syncControls.refreshSyncStatus();
    }
    expect(getLiveRegions("polite")[0]?.text).toBe("");

    // Meaningful sync state transition announces politely.
    syncState = "up_to_date";
    syncPercent = 100;
    completedEntries = 100;
    syncControls.refreshSyncStatus();
    expect(getLiveRegions("polite")[0]?.text).toBe(
      `${t("sync.label")}: ${t("sync.state.up_to_date")}`,
    );

    // Intermediate normal storage usage updates do not announce.
    storageStatus = { storageUsedBytes: 50, storageLimitBytes: 100 };
    storageControls.refreshStorageStatus();
    expect(getLiveRegions("polite")[1]?.text).toBe("");

    // Storage warning transition announces politely.
    storageStatus = { storageUsedBytes: 95, storageLimitBytes: 100 };
    storageDisplayState = "near_limit";
    storageControls.refreshStorageStatus();
    expect(getLiveRegions("polite")[1]?.text).toBe(
      `${t("storage.label")}: ${t("storage.warning", { usage: "95 B / 100 B (95%)" })}`,
    );

    // Cleanup removes live region nodes.
    syncControls.dispose();
    storageControls.dispose();
    expect(getLiveRegions()).toHaveLength(0);
  });
});
