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
});
