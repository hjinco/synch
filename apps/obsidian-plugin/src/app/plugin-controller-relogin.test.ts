import { TFile } from "obsidian";
import { AuthClient } from "@synch/sync-client/auth";
import { encryptSyncBlob, hashBytes } from "@synch/sync-client/core";
import { SyncEngine } from "@synch/sync-client/engine";
import { afterEach, expect, it, vi } from "vitest";
import { createDexieSyncStore } from "../adapters/dexie-store";
import * as browser from "../adapters/external-browser";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { createTestPlugin } from "../test-support/test-plugin";
import { resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { createConnectedPlugin, initializePluginController, mockOnlineReadinessRequests } from "./__tests__/readiness-helpers";
import { SynchPluginController } from "./plugin-controller";

afterEach(() => {
  vi.restoreAllMocks();
  resetObsidianMocks();
});

it("keeps the synced entry and revision when a note is renamed and edited before signing back in", async () => {
  const plugin = await createConnectedPlugin();
  const vault = createTestPlugin().app.vault;
  const note = Object.assign(new TFile(), { path: "original.md", stat: { size: 4, mtime: 1, ctime: 1 } });
  const handlers = new Map<string, (file: TFile, oldPath?: string) => void>();
  Object.assign(vault, {
    on: (name: string, handler: (file: TFile, oldPath?: string) => void) => handlers.set(name, handler),
    getFiles: () => [note],
    getAbstractFileByPath: (path: string) => path === note.path ? note : null,
    readBinary: (file: TFile) => vault.adapter.readBinary(file.path),
  });
  Object.assign(plugin.app, { vault, workspace: { getLeavesOfType: () => [] } });
  Object.assign(plugin, { registerEvent: vi.fn() });

  const controller = new SynchPluginController({ plugin, refreshUi: vi.fn() });
  const store = await createDexieSyncStore(plugin);
  try {
    const secret = await readStoredRemoteVaultKeySecret(plugin);
    if (!secret) throw new Error("Expected a saved vault key");
    await vault.adapter.write(note.path, "seed");
    const bytes = new Uint8Array(await vault.readBinary(note));
    const hash = await hashBytes(bytes);
    await store.writeSyncConnection({ remoteVaultId: "vault-1", localVaultId: await store.readLocalVaultId(), lastPulledCursor: 3 });
    await store.putBlob({
      blobId: "original-blob", hash, cachedAt: 1,
      encryptedBytes: await encryptSyncBlob(secret.remoteVaultKey, bytes, { blobId: "original-blob" }),
    });
    await store.upsertEntry({
      entryId: "synced-note", path: note.path, revision: 3, blobId: "original-blob", hash,
      deleted: false, updatedAt: 1, localMtime: note.stat.mtime, localSize: note.stat.size,
    });
    setRequestUrlMock(async (input) => {
      const url = String((input as { url: string }).url);
      if (url.endsWith("/api/auth/get-session")) return { status: 401, json: {} };
      if (url.endsWith("/v1/obsidian-plugin/version-check")) {
        return { status: 200, json: { status: "ok", minVersion: "0.0.1", apiMajor: 1 } };
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    await initializePluginController(controller);
    controller.registerVaultEvents();
    await controller.ensureAutoSyncState();
    expect(controller.getAuthReadiness().state).toBe("rejected");

    const oldPath = note.path;
    note.path = "renamed.md";
    await vault.adapter.rename(oldPath, note.path);
    handlers.get("rename")!(note, oldPath);
    await vault.adapter.write(note.path, "edited");
    Object.assign(note.stat, { size: 6, mtime: 2 });
    handlers.get("modify")!(note);

    mockOnlineReadinessRequests();
    vi.spyOn(AuthClient.prototype, "startDeviceAuthorization").mockResolvedValue({
      deviceCode: "code", userCode: "ABC", verificationUri: "https://test.invalid",
      verificationUriComplete: "https://test.invalid", expiresIn: 60, interval: 0,
    });
    vi.spyOn(AuthClient.prototype, "pollDeviceAuthorization").mockResolvedValue({
      status: "approved", accessToken: "renewed-token", expiresIn: 60, scope: "",
    });
    vi.spyOn(browser, "openExternalUrl").mockImplementation(() => {});
    vi.spyOn(SyncEngine.prototype, "startAutoSync").mockResolvedValue(true);
    vi.spyOn(SyncEngine.prototype, "syncNow").mockResolvedValue(true);
    await controller.beginDeviceLogin();

    expect(controller.getAuthReadiness().state).toBe("verified");
    const editedHash = await hashBytes(new Uint8Array(await vault.readBinary(note)));
    expect(await store.getEntryByPath(note.path)).toMatchObject({ entryId: "synced-note", hash: editedHash });
    expect(await store.listDirtyEntries()).toMatchObject([
      { entryId: "synced-note", baseRevision: 3, op: "upsert", hash: editedHash },
    ]);
  } finally {
    await controller.stop();
    await store.close();
  }
});
