import { SyncAccessClient } from "@synch/sync-client/remote";
import { ApiRequestError } from "@synch/sync-client/http";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { beforeEach, describe, expect, it, vi } from "bun:test";

import {
  getNotices,
  resetObsidianMocks,
} from "../test-stubs/obsidian";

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
  bootstrapResponse,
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

  it("restores a paused vault without a version check or sync token", async () => {
    const plugin = await createConnectedPlugin({ syncEnabled: false });
    mockStoredConnection();
    vi.spyOn(controllerPrototype, "initializeStore").mockResolvedValue();
    const request = mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/vaults/vault-1/bootstrap": bootstrapResponse,
    });
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      expect(controller.getServerCompatibilityStatus()).toEqual({ state: "idle" });
      expect(request.mock.calls.map(([input]) => new URL((input as { url: string }).url).pathname))
        .toEqual(["/v1/auth/get-session", "/v1/vaults/vault-1/bootstrap"]);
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
