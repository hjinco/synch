import { SyncAccessClient } from "@synch/sync-client/remote";
import { ApiRequestError } from "@synch/sync-client/http";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  getNotices,
  resetObsidianMocks,
  setRequestUrlMock,
} from "../test-stubs/obsidian";
import { t } from "../i18n";

import { SyncController } from "./sync-controller";
import { SYNCH_SETTINGS_KEY } from "../settings/schema";
import {
  createPluginWithSettings,
  createConnectedPlugin,
  mockStoredConnection,
  startPluginController,
  mockOnlineReadinessRequests,
} from "./__tests__/readiness-helpers";

const controllerPrototype = SyncController.prototype;

describe("SynchPluginController sync enabled setting", () => {
  beforeEach(() => {
    resetObsidianMocks();
    vi.restoreAllMocks();
  });

  it("does not start auto sync when persisted sync is disabled", async () => {
    const plugin = createPluginWithSettings({
      syncEnabled: false,
    });
    const ensureAutoSyncState = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    const stopAutoSyncAndMarkPaused = vi.spyOn(controllerPrototype, "stopAutoSyncAndMarkPaused").mockImplementation(() => {});
    const controller = await startPluginController(plugin);

    await controller.ensureAutoSyncState();

    expect(ensureAutoSyncState).not.toHaveBeenCalled();
    expect(stopAutoSyncAndMarkPaused).toHaveBeenCalledTimes(1);
  });

  it("silently persists automatic sync off after a server pause and preserves the vault key", async () => {
    const plugin = await createConnectedPlugin({ syncEnabled: true });
    const controller = await startPluginController(plugin);
    const keyBefore = await readStoredRemoteVaultKeySecret(plugin);
    const noticesBefore = getNotices().length;
    const runtime = (controller as unknown as {
      syncController: { syncRuntime: { deps: { onSyncError(error: Error, phase: string): void } } };
    }).syncController.syncRuntime;
    runtime.deps.onSyncError(new ApiRequestError(503, "sync_paused", "paused"), "auto_sync");
    await vi.waitFor(() => expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({ syncEnabled: false }));
    expect(controller.isSyncEnabled()).toBe(false);
    expect(await readStoredRemoteVaultKeySecret(plugin)).toEqual(keyBefore);
    const ensureAutoSyncState = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    await controller.ensureAutoSyncState();
    expect(ensureAutoSyncState).not.toHaveBeenCalled();
    expect(getNotices()).toHaveLength(noticesBefore);
  });

  it("starts the existing auto sync flow when sync is enabled", async () => {
    const plugin = await createConnectedPlugin({
      syncEnabled: false,
    });
    mockOnlineReadinessRequests();
    mockStoredConnection();
    vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
    const ensureAutoSyncState = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });

    const issueToken = vi.spyOn(SyncAccessClient.prototype, "issueSyncToken");
    await controller.setSyncEnabled(true);

    expect(issueToken).toHaveBeenCalledWith(
      "http://127.0.0.1:8787", "stored-token",
      expect.objectContaining({ vaultId: "vault-1", resumeSync: true }),
    );
    expect(ensureAutoSyncState).toHaveBeenCalledTimes(1);
    expect(refreshUi).toHaveBeenCalled();
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({
      syncEnabled: true,
    });
  });

  it("keeps sync disabled and preserves the vault when server resume fails", async () => {
    const plugin = await createConnectedPlugin({ syncEnabled: false });
    mockOnlineReadinessRequests();
    mockStoredConnection();
    const ensure = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    const key = await readStoredRemoteVaultKeySecret(plugin);
    vi.spyOn(SyncAccessClient.prototype, "issueSyncToken").mockRejectedValue(new ApiRequestError(503, "sync_paused", "repair required"));
    await controller.setSyncEnabled(true);
    expect(controller.isSyncEnabled()).toBe(false);
    expect(ensure).not.toHaveBeenCalled();
    expect(await readStoredRemoteVaultKeySecret(plugin)).toEqual(key);
    expect(getNotices().length).toBeGreaterThan(0);
  });

  it("does not enable sync when the server requires a plugin update", async () => {
    const plugin = createPluginWithSettings({
      syncEnabled: false,
    });
    setRequestUrlMock(
      vi.fn(async () => ({
        status: 200,
        json: {
          status: "update_required",
          minVersion: "1.2.0",
          apiMajor: 1,
          message: "Update Synch before syncing.",
        },
      })),
    );
    const ensureAutoSyncState = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    const stopAutoSyncAndMarkNotReady = vi.spyOn(controllerPrototype, "stopAutoSyncAndMarkNotReady").mockImplementation(() => {});
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });

    expect(controller.getSyncState()).toBe("update_required");
    expect(getNotices()).toContainEqual({
      message: t("plugin.latestAvailable"),
      timeout: 0,
    });

    await controller.setSyncEnabled(true);
    await controller.ensureAutoSyncState();

    expect(controller.getServerCompatibilityStatus()).toEqual({
      state: "update_required",
      currentVersion: "0.0.1",
      minVersion: "1.2.0",
      message: t("plugin.latestAvailable"),
    });
    expect(ensureAutoSyncState).not.toHaveBeenCalled();
    expect(stopAutoSyncAndMarkNotReady).toHaveBeenCalled();
    expect(controller.isSyncEnabled()).toBe(false);
    expect(refreshUi).toHaveBeenCalled();
    expect(
      getNotices().filter(
        (notice) => notice.message === t("plugin.latestAvailable"),
      ),
    )
      .toHaveLength(2);
  });

  it.each([
    ["does not enable sync when the server API major is incompatible", "http://127.0.0.1:8787"],
    ["still blocks sync for self-hosted servers when API major is incompatible", "https://custom.synch.test"],
  ])("%s", async (_, apiBaseUrl) => {
    const plugin = createPluginWithSettings({ apiBaseUrl, syncEnabled: false });
    setRequestUrlMock(
      vi.fn(async () => ({
        status: 200,
        json: {
          status: "ok",
          minVersion: "0.0.9",
          apiMajor: 2,
        },
      })),
    );
    const ensureAutoSyncState = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    const stopAutoSyncAndMarkNotReady = vi.spyOn(controllerPrototype, "stopAutoSyncAndMarkNotReady").mockImplementation(() => {});
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });

    const message = t("plugin.serverIncompatible");
    expect(controller.getSyncState()).toBe("update_required");
    expect(controller.getServerCompatibilityStatus()).toEqual({
      state: "incompatible",
      currentVersion: "0.0.1",
      minVersion: "0.0.9",
      apiMajor: 2,
      message,
    });

    await controller.setSyncEnabled(true);
    await controller.ensureAutoSyncState();

    expect(ensureAutoSyncState).not.toHaveBeenCalled();
    expect(stopAutoSyncAndMarkNotReady).toHaveBeenCalled();
    expect(controller.isSyncEnabled()).toBe(false);
    expect(getNotices().filter((notice) => notice.message === message)).toHaveLength(2);
  });

  it("stops auto sync and persists disabled state when sync is disabled", async () => {
    const plugin = createPluginWithSettings({
      syncEnabled: true,
    });
    const stopAutoSyncAndMarkPaused = vi.spyOn(controllerPrototype, "stopAutoSyncAndMarkPaused").mockImplementation(() => {});
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });

    await controller.setSyncEnabled(false);

    expect(stopAutoSyncAndMarkPaused).toHaveBeenCalledTimes(1);
    expect(refreshUi).toHaveBeenCalled();
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({
      syncEnabled: false,
    });
  });

  it("persists disabled sync when storage quota is exceeded", async () => {
    const plugin = createPluginWithSettings({
      syncEnabled: true,
    });
    const stopAutoSyncAndMarkPaused = vi.spyOn(controllerPrototype, "stopAutoSyncAndMarkPaused");
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });

    const { syncRuntime } = (controller as unknown as {
      syncController: {
        syncRuntime: {
          deps: {
            onStorageQuotaExceeded: () => Promise<void>;
          };
        };
      };
    }).syncController;
    await syncRuntime.deps.onStorageQuotaExceeded();

    expect(stopAutoSyncAndMarkPaused).toHaveBeenCalledTimes(1);
    expect(refreshUi).toHaveBeenCalled();
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({
      syncEnabled: false,
    });
    expect(plugin.savedData?.storageIssue).toBeUndefined();
    expect(controller.getStorageDisplayState()).toBe("needs_more_storage");
    expect(getNotices().map((notice) => notice.message)).toContain(
      t("storage.quotaExceeded"),
    );
  });

  it("clears the storage issue after sync reaches up to date", async () => {
    const plugin = createPluginWithSettings({
      syncEnabled: true,
    });
    const controller = await startPluginController(plugin);

    const syncController = (controller as unknown as {
      syncController: {
        syncRuntime: {
          deps: {
            onStorageQuotaExceeded: () => Promise<void>;
          };
        };
        setSyncStatus: (status: "up_to_date") => void;
      };
    }).syncController;
    await syncController.syncRuntime.deps.onStorageQuotaExceeded();

    expect(plugin.savedData?.storageIssue).toBeUndefined();
    expect(controller.getStorageDisplayState()).toBe("needs_more_storage");

    syncController.setSyncStatus("up_to_date");

    expect(controller.getStorageDisplayState()).toBe("normal");
  });

  it("routes sync runtime updates through granular UI events", async () => {
    const plugin = createPluginWithSettings({
      syncEnabled: true,
    });
    const refreshUi = vi.fn();
    const emitUiEvent = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi, emitUiEvent });
    refreshUi.mockClear();
    emitUiEvent.mockClear();

    const { syncController } = controller as unknown as {
      syncController: {
        deps: {
          onSyncStatusChange: () => void;
          onStorageStatusChange: () => void;
          onBlockedSyncFilesChange: () => void;
        };
      };
    };

    syncController.deps.onSyncStatusChange();
    syncController.deps.onStorageStatusChange();
    syncController.deps.onBlockedSyncFilesChange();

    expect(emitUiEvent.mock.calls.map(([event]) => event)).toEqual([
      { type: "sync-status-changed" },
      { type: "storage-status-changed" },
      { type: "file-size-blocked-changed" },
    ]);
    expect(refreshUi).not.toHaveBeenCalled();
  });
});
