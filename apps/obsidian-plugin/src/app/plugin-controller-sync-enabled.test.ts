import { SyncAccessClient } from "@synch/sync-client/remote";
import { ApiRequestError } from "@synch/sync-client/http";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import { getNotices, resetObsidianMocks } from "../test-stubs/obsidian";

import { SyncController } from "./sync-controller";
import { SYNCH_SETTINGS_KEY } from "../settings/schema";
import {
  createPluginWithSettings,
  createConnectedPlugin,
  mockStoredConnection,
  startPluginController,
  mockOnlineReadinessRequests,
  mockRequests,
  sessionResponse,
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
    const ensureAutoSyncState = vi
      .spyOn(controllerPrototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const stopAutoSyncAndMarkPaused = vi
      .spyOn(controllerPrototype, "stopAutoSyncAndMarkPaused")
      .mockImplementation(() => {});
    const controller = await startPluginController(plugin);

    await controller.ensureAutoSyncState();

    expect(ensureAutoSyncState).not.toHaveBeenCalled();
    expect(stopAutoSyncAndMarkPaused).toHaveBeenCalledTimes(1);
  });

  it("restores a paused vault without a version check or sync token", async () => {
    const plugin = await createConnectedPlugin({ syncEnabled: false });
    mockStoredConnection();
    vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
    const request = mockRequests({
      "/v1/auth/get-session": sessionResponse,
    });
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      expect(controller.getServerCompatibilityStatus()).toEqual({ state: "idle" });
      expect(
        request.mock.calls.map(([input]) => new URL((input as { url: string }).url).pathname),
      ).toEqual(["/v1/auth/get-session"]);
    } finally {
      await controller.stop();
    }
  });

  it("starts the existing auto sync flow when sync is enabled", async () => {
    const plugin = await createConnectedPlugin({
      syncEnabled: false,
    });
    mockOnlineReadinessRequests();
    mockStoredConnection();
    vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
    const ensureAutoSyncState = vi
      .spyOn(controllerPrototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });

    const issueToken = vi.spyOn(SyncAccessClient.prototype, "issueSyncToken");
    await controller.setSyncEnabled(true);

    expect(issueToken).toHaveBeenCalledWith(
      "http://127.0.0.1:8787",
      "stored-token",
      expect.objectContaining({ vaultId: "vault-1", resumeSync: true }),
    );
    expect(ensureAutoSyncState).toHaveBeenCalledTimes(1);
    expect(refreshUi).toHaveBeenCalled();
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({
      syncEnabled: true,
    });
  });

  it("disconnects a revoked paused vault when resume checks access", async () => {
    const plugin = await createConnectedPlugin({ syncEnabled: false });
    mockStoredConnection();
    vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
    vi.spyOn(controllerPrototype, "resetLocalSyncState").mockResolvedValue();
    mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/sync/token": () => ({ status: 403, json: { error: "forbidden" } }),
    });
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      await controller.setSyncEnabled(true);
      expect(controller.hasConnectedRemoteVault()).toBe(false);
      expect(controller.isSyncEnabled()).toBe(false);
      expect(await readStoredRemoteVaultKeySecret(plugin)).toBeNull();
    } finally {
      await controller.stop();
    }
  });

  it.each([403, 404])(
    "preserves the paused connection on a proxy HTTP %s during resume",
    async (status) => {
      const plugin = await createConnectedPlugin({ syncEnabled: false });
      mockStoredConnection();
      vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
      const reset = vi.spyOn(controllerPrototype, "resetLocalSyncState").mockResolvedValue();
      mockRequests({
        "/v1/auth/get-session": sessionResponse,
        "/v1/sync/token": () => ({ status, text: "<html>Proxy error</html>" }),
      });
      const controller = await startPluginController(plugin);
      try {
        await controller.ensureAutoSyncState();
        await controller.setSyncEnabled(true);
        expect(controller.isSyncEnabled()).toBe(false);
        expect(controller.hasConnectedRemoteVault()).toBe(true);
        expect(await readStoredRemoteVaultKeySecret(plugin)).not.toBeNull();
        expect(reset).not.toHaveBeenCalled();
      } finally {
        await controller.stop();
      }
    },
  );

  it("keeps sync disabled and preserves the vault when server resume fails", async () => {
    const plugin = await createConnectedPlugin({ syncEnabled: false });
    mockOnlineReadinessRequests();
    mockStoredConnection();
    const ensure = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    const key = await readStoredRemoteVaultKeySecret(plugin);
    vi.spyOn(SyncAccessClient.prototype, "issueSyncToken").mockRejectedValue(
      new ApiRequestError(503, "sync_paused", "repair required"),
    );
    await controller.setSyncEnabled(true);
    expect(controller.isSyncEnabled()).toBe(false);
    expect(ensure).not.toHaveBeenCalled();
    expect(await readStoredRemoteVaultKeySecret(plugin)).toEqual(key);
    expect(getNotices().length).toBeGreaterThan(0);
  });

  it("stops auto sync and persists disabled state when sync is disabled", async () => {
    const plugin = createPluginWithSettings({
      syncEnabled: true,
    });
    const stopAutoSyncAndMarkPaused = vi
      .spyOn(controllerPrototype, "stopAutoSyncAndMarkPaused")
      .mockImplementation(() => {});
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });

    await controller.setSyncEnabled(false);

    expect(stopAutoSyncAndMarkPaused).toHaveBeenCalledTimes(1);
    expect(refreshUi).toHaveBeenCalled();
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({
      syncEnabled: false,
    });
  });

  it("stops immediately, stays paused after a write failure and retries without resuming", async () => {
    const plugin = createPluginWithSettings();
    const stop = vi
      .spyOn(controllerPrototype, "stopAutoSyncAndMarkPaused")
      .mockImplementation(() => {});
    const start = vi.spyOn(controllerPrototype, "ensureAutoSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    const write = Promise.withResolvers<void>();
    const save = vi.spyOn(plugin, "saveData").mockImplementationOnce(() => write.promise);
    try {
      const pause = controller.setSyncEnabled(false);
      expect(stop).toHaveBeenCalledOnce();
      expect(controller.isSyncEnabled()).toBe(false);
      write.reject(new Error("disk full"));
      await expect(pause).rejects.toThrow("disk full");
      expect(controller.hasUnsavedPause()).toBe(true);
      await controller.ensureAutoSyncState();
      expect(start).not.toHaveBeenCalled();
      await controller.setSyncEnabled(false);
      expect(save).toHaveBeenCalledTimes(2);
      expect(controller.hasUnsavedPause()).toBe(false);
      expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({ syncEnabled: false });
    } finally {
      await controller.stop();
    }
  });

  it("does not start sync if saving the enabled state fails", async () => {
    const plugin = createPluginWithSettings({ syncEnabled: false });
    const controller = await startPluginController(plugin);
    const ensure = vi.spyOn(controller, "ensureAutoSyncState").mockResolvedValue();
    vi.spyOn(plugin, "saveData").mockRejectedValueOnce(new Error("disk full"));
    try {
      await expect(controller.setSyncEnabled(true)).rejects.toThrow("disk full");
      expect(controller.isSyncEnabled()).toBe(false);
      expect(ensure).not.toHaveBeenCalled();
      await controller.setSyncEnabled(true);
      expect(ensure).toHaveBeenCalledOnce();
      expect(controller.isSyncEnabled()).toBe(true);
    } finally {
      await controller.stop();
    }
  });

  it("keeps a newer pause when an earlier resume is still saving", async () => {
    const plugin = createPluginWithSettings({ syncEnabled: false });
    const controller = await startPluginController(plugin);
    const ensure = vi.spyOn(controller, "ensureAutoSyncState").mockResolvedValue();
    const started = Promise.withResolvers<void>();
    const write = Promise.withResolvers<void>();
    vi.spyOn(plugin, "saveData").mockImplementationOnce(() => {
      started.resolve();
      return write.promise;
    });
    try {
      const resume = controller.setSyncEnabled(true);
      await started.promise;
      const pause = controller.setSyncEnabled(false);
      write.resolve();
      await Promise.all([resume, pause]);
      expect(controller.isSyncEnabled()).toBe(false);
      expect(controller.hasUnsavedPause()).toBe(false);
      expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({ syncEnabled: false });
      expect(ensure).not.toHaveBeenCalled();
    } finally {
      await controller.stop();
    }
  });

  it("keeps a pending-initial-sync vault paused across restart and focus, persists rule edits locally, and starts sync on Start sync", async () => {
    const plugin = await createConnectedPlugin({
      syncEnabled: false,
      pendingInitialSync: true,
    });
    Object.assign(plugin.app, {
      vault: {
        configDir: ".obsidian",
      },
    });
    mockOnlineReadinessRequests();
    mockStoredConnection();
    vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
    const ensureAutoSyncState = vi
      .spyOn(controllerPrototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const resumeAutoSync = vi.spyOn(controllerPrototype, "resumeAutoSync").mockResolvedValue();
    const reconcileAfterFileRuleChange = vi
      .spyOn(controllerPrototype, "reconcileAfterFileRuleChange")
      .mockResolvedValue();
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      controller.queueAutoSyncResume();
      await Promise.resolve();
      expect(controller.isSyncEnabled()).toBe(false);
      expect(controller.isPendingInitialSync()).toBe(true);
      expect(ensureAutoSyncState).not.toHaveBeenCalled();
      expect(resumeAutoSync).not.toHaveBeenCalled();

      // Editing file rules, excluded folders, sync frequency, and conflict policy persists locally while paused
      await controller.updateSyncFileRule("includeVideos", false);
      await controller.updateExcludedFolders(["Archives"]);
      await controller.setSyncIntervalMs(300_000);
      await controller.setConflictPolicy("prefer-remote");
      expect(ensureAutoSyncState).not.toHaveBeenCalled();
      expect(reconcileAfterFileRuleChange).not.toHaveBeenCalled();
      expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({
        syncEnabled: false,
        pendingInitialSync: true,
        syncIntervalMs: 300_000,
        conflictPolicy: "prefer-remote",
        fileRules: expect.objectContaining({
          includeVideos: false,
          excludedFolders: ["Archives"],
        }),
      });

      // Clicking Start sync clears pendingInitialSync and starts auto sync with saved rules
      await controller.setSyncEnabled(true);
      expect(controller.isSyncEnabled()).toBe(true);
      expect(controller.isPendingInitialSync()).toBe(false);
      expect(ensureAutoSyncState).toHaveBeenCalledTimes(1);
      expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({
        syncEnabled: true,
        pendingInitialSync: false,
      });
    } finally {
      await controller.stop();
    }
  });

  it("continues syncing automatically on startup for upgraded connected vaults without pendingInitialSync", async () => {
    const plugin = await createConnectedPlugin({
      syncEnabled: true,
    });
    mockOnlineReadinessRequests();
    mockStoredConnection();
    vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
    const ensureAutoSyncState = vi
      .spyOn(controllerPrototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      expect(controller.isSyncEnabled()).toBe(true);
      expect(controller.isPendingInitialSync()).toBe(false);
      expect(ensureAutoSyncState).toHaveBeenCalledTimes(1);
    } finally {
      await controller.stop();
    }
  });
});
