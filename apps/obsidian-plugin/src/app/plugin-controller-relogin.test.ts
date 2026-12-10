import { AuthClient } from "@synch/sync-client/auth";
import { hashBytes } from "@synch/sync-runtime/content";
import { SyncRuntime } from "@synch/sync-runtime/testing";
import { afterEach, expect, it, vi } from "vitest";
import { createDexieSyncStore } from "../adapters/dexie-store";
import * as browser from "../adapters/external-browser";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { createTestPlugin } from "../test-support/test-plugin";
import { resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { createConnectedPlugin, initializePluginController, mockOnlineReadinessRequests } from "./__tests__/readiness-helpers";
import { seedStartupNote } from "./__tests__/startup-note";
import { SynchPluginController } from "./plugin-controller";

afterEach(() => {
  vi.restoreAllMocks();
  resetObsidianMocks();
});

it("keeps the synced entry and revision when a note is renamed and edited before signing back in", async () => {
  const plugin = await createConnectedPlugin();
  const vault = createTestPlugin().app.vault;
  Object.assign(plugin.app, { vault, workspace: { getLeavesOfType: () => [] } });

  const controller = new SynchPluginController({ plugin, refreshUi: vi.fn() });
  const store = await createDexieSyncStore(plugin);
  try {
    const secret = await readStoredRemoteVaultKeySecret(plugin);
    if (!secret) throw new Error("Expected a saved vault key");
    const { file, rename, edit } = await seedStartupNote(plugin, store, secret.remoteVaultKey);
    await store.writeSyncConnection({ remoteVaultId: "vault-1", localVaultId: await store.readLocalVaultId(), lastPulledCursor: 3 });
    setRequestUrlMock(async (input) => {
      const url = String((input as { url: string }).url);
      if (url.endsWith("/v1/auth/get-session")) return { status: 401, json: {} };
      if (url.endsWith("/v1/obsidian-plugin/version-check")) {
        return { status: 200, json: { status: "ok", minVersion: "0.0.1", apiMajor: 1 } };
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    await initializePluginController(controller);
    controller.registerVaultEvents();
    await controller.ensureAutoSyncState();
    expect(controller.getAuthReadiness().state).toBe("rejected");

    await rename("renamed.md");
    await edit("edited");

    mockOnlineReadinessRequests();
    vi.spyOn(AuthClient.prototype, "startDeviceAuthorization").mockResolvedValue({
      deviceCode: "code", userCode: "ABC", verificationUri: "https://test.invalid",
      verificationUriComplete: "https://test.invalid", expiresIn: 60, interval: 0,
    });
    vi.spyOn(AuthClient.prototype, "pollDeviceAuthorization").mockResolvedValue({
      status: "approved", accessToken: "renewed-token", expiresIn: 60, scope: "",
    });
    vi.spyOn(browser, "openExternalUrl").mockImplementation(() => {});
    vi.spyOn(SyncRuntime.prototype, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(SyncRuntime.prototype, "syncNow").mockResolvedValue(true);
    await controller.beginDeviceLogin();

    expect(controller.getAuthReadiness().state).toBe("verified");
    const editedHash = await hashBytes(new Uint8Array(await vault.readBinary(file)));
    expect(await store.getEntryByPath(file.path)).toMatchObject({ entryId: "synced-note", hash: editedHash });
    expect(await store.listDirtyEntries()).toMatchObject([
      { entryId: "synced-note", baseRevision: 3, op: "upsert", hash: editedHash },
    ]);
  } finally {
    await controller.stop();
    await store.close();
  }
});
