import { TFile, WorkspaceLeaf } from "obsidian";
import { WasmRuntime } from "@synch/sync-runtime/testing";
import { createDexieSyncStore } from "../adapters/dexie-store";
import { SynchVersionHistoryView } from "../ui/version-history/version-history-view";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import {
  getNotices,
  getCreatedElementTexts,
  resetObsidianMocks,
  setRequestUrlMock,
} from "../test-stubs/obsidian";
import { ObsidianAuthSessionTokenStore } from "../adapters/auth-session-storage";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { t } from "../i18n";
import { SyncController } from "./sync-controller";
import { SynchPluginController } from "./plugin-controller";
import {
  createConnectedPlugin,
  mockStoredConnection,
  initializePluginController,
  startPluginController,
  mockOnlineReadinessRequests,
  mockRequests,
  sessionResponse,
  bootstrapResponse,
  storedConnection,
} from "./__tests__/readiness-helpers";

const syncRuntime = SyncController.prototype;

function mockStoredVaultStartup() {
  mockStoredConnection();
  const initializeStore = vi.spyOn(syncRuntime, "initializeStore").mockResolvedValue();
  const startSync = vi.spyOn(syncRuntime, "ensureAutoSyncState").mockResolvedValue();
  return { initializeStore, startSync };
}

describe("SynchPluginController readiness reconciliation", () => {
  beforeEach(() => {
    resetObsidianMocks();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("migrates legacy credentials before authenticating and restoring the vault", async () => {
    const plugin = await createConnectedPlugin({}, { legacySecrets: true });
    mockOnlineReadinessRequests();
    mockStoredConnection();
    vi.spyOn(syncRuntime, "initializeStore").mockResolvedValue();
    const controller = await startPluginController(plugin);

    await expect(new ObsidianAuthSessionTokenStore(plugin).read()).resolves.toBe("stored-token");
    await expect(readStoredRemoteVaultKeySecret(plugin)).resolves.toEqual({
      remoteVaultKey: new Uint8Array(32).fill(1),
    });

    await controller.ensureAutoSyncState();

    expect(controller.getAuthStatusLabel()).toBe(
      t("auth.signedIn", { name: "user@example.com" }),
    );
    expect(controller.getRemoteVaultStatusLabel()).toBe(
      t("vault.loaded", { label: "Recovered" }),
    );
  });

  it("keeps a restored history pane offline while paused and loads it when sync is enabled", async () => {
    const plugin = await createConnectedPlugin({ syncEnabled: false, syncIntervalMs: 0 });
    const file = Object.assign(new TFile(), { path: "note.md" });
    const leaf = new WorkspaceLeaf();
    Object.assign(plugin.app, {
      workspace: { getActiveFile: () => file, getLeavesOfType: () => [leaf] },
      vault: { configDir: ".obsidian", getFiles: () => [file] },
    });
    const store = await createDexieSyncStore(plugin);
    try {
      await store.writeSyncConnection({ ...storedConnection(), localVaultId: await store.readLocalVaultId() });
      await store.upsertEntry({
        entryId: "entry-1", path: file.path, revision: 1, blobId: "blob", hash: "hash",
        deleted: false, localMtime: 1, localSize: 2, updatedAt: 1,
      });
    } finally {
      await store.close();
    }
    mockOnlineReadinessRequests();
    const pageRequested = Promise.withResolvers<void>();
    const sendPage = Promise.withResolvers<void>();
    const openSocket = vi.fn();
    class HistorySocket extends EventTarget {
      constructor() {
        super();
        openSocket();
        queueMicrotask(() => this.dispatchEvent(new Event("open")));
      }
      send(data: string): void {
        const { type, requestId, entryId } = JSON.parse(data);
        const reply = (body: object) => this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ ...body, requestId }),
        }));
        if (type === "hello") {
          queueMicrotask(() => reply({ type: "hello_ack", apiVersion: "2026.12.13", cursor: 0,
            policy: { storageLimitBytes: 1000, maxFileSizeBytes: 100 },
            storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000 } }));
        } else if (type === "list_entry_versions") {
          pageRequested.resolve();
          void sendPage.promise.then(() => reply({
            type: "entry_versions_listed", entryId, versions: [], hasMore: false, nextBefore: null,
          }));
        }
      }
      close(): void {
        this.dispatchEvent(new Event("close"));
      }
    }
    vi.stubGlobal("WebSocket", HistorySocket);
    const list = vi.spyOn(WasmRuntime.prototype, "listEntryVersionsForPath");
    const controller = new SynchPluginController({ plugin, refreshUi: vi.fn() });
    try {
      await initializePluginController(controller);
      const view = new SynchVersionHistoryView(leaf, controller);
      leaf.view = view;
      await view.onOpen();
      await controller.ensureAutoSyncState();
      expect(getCreatedElementTexts()).toContain(t("sync.paused"));
      expect(controller.isSyncEnabled()).toBe(false);
      expect(list).not.toHaveBeenCalled();
      expect(openSocket).not.toHaveBeenCalled();

      const page = view.refresh("manual");
      await pageRequested.promise;
      const paused = Promise.withResolvers<void>();
      const stop = syncRuntime.stopAutoSyncAndMarkPaused;
      const pause = vi.spyOn(syncRuntime, "stopAutoSyncAndMarkPaused").mockImplementation(function (this: SyncController) {
        stop.call(this);
        paused.resolve();
      });
      controller.queueAutoSyncResume();
      await paused.promise;
      expect(pause).toHaveBeenCalledOnce();
      sendPage.resolve();
      await page;
      expect(getCreatedElementTexts()).toContain(t("version.empty"));
      list.mockResolvedValue(null);
      expect(list).toHaveBeenCalledExactlyOnceWith(file.path, null, 25);
      expect(controller.isSyncEnabled()).toBe(false);
      await view.refresh();
      expect(list).toHaveBeenCalledOnce();

      vi.spyOn(syncRuntime, "ensureAutoSyncState").mockResolvedValue();
      await controller.setSyncEnabled(true);
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      sendPage.resolve();
      await controller.stop();
      vi.unstubAllGlobals();
    }
  });

  it("keeps startup offline as offline instead of treating the stored token as rejected", async () => {
    const plugin = await createConnectedPlugin();
    setRequestUrlMock(
      vi.fn(async () => {
        throw new Error("Failed to fetch");
      }),
    );
    const { initializeStore, startSync } = mockStoredVaultStartup();
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();

    expect(controller.getAuthStatusLabel()).toBe(t("network.requiredDesc"));
    expect(controller.getSyncState()).toBe("offline");
    expect(initializeStore).not.toHaveBeenCalled();
    expect(startSync).not.toHaveBeenCalled();
  });

  it("restores the stored vault but keeps auto sync paused when sync is disabled", async () => {
    const plugin = await createConnectedPlugin({
      syncEnabled: false,
    });
    mockOnlineReadinessRequests();
    const { initializeStore, startSync } = mockStoredVaultStartup();
    const stopAutoSyncAndMarkPaused = vi
      .spyOn(syncRuntime, "stopAutoSyncAndMarkPaused")
      .mockImplementation(() => {});
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();

    expect(controller.getAuthStatusLabel()).toBe(
      t("auth.signedIn", { name: "user@example.com" }),
    );
    expect(controller.getAuthStatusLabel()).toContain("user@example.com");
    expect(controller.getRemoteVaultStatusLabel()).toBe(
      t("vault.loaded", { label: "Recovered" }),
    );
    expect(controller.getRemoteVaultStatusLabel()).toContain("Recovered");
    expect(initializeStore).toHaveBeenCalledWith("vault-1", expect.any(AbortSignal));
    expect(stopAutoSyncAndMarkPaused).toHaveBeenCalledTimes(1);
    expect(startSync).not.toHaveBeenCalled();
  });

  it("refreshes file-size blocked UI after the stored sync store is initialized", async () => {
    const plugin = await createConnectedPlugin();
    mockOnlineReadinessRequests();
    mockStoredVaultStartup();
    const emitUiEvent = vi.fn();
    const controller = await startPluginController(plugin, { emitUiEvent });
    emitUiEvent.mockClear();
    await controller.ensureAutoSyncState();

    expect(emitUiEvent).toHaveBeenCalledWith({
      type: "file-size-blocked-changed",
    });
  });

  it("revalidates auth, restores the stored vault, and starts sync after reconnect", async () => {
    let offline = true;
    const plugin = await createConnectedPlugin();
    mockRequests(
      { "/v1/auth/get-session": sessionResponse, "/v1/vaults/vault-1/bootstrap": bootstrapResponse },
      () => offline,
    );
    const { initializeStore, startSync } = mockStoredVaultStartup();
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();
    expect(controller.getSyncState()).toBe("offline");

    offline = false;
    controller.queueAutoSyncResume();
    await flushPromises();

    expect(controller.getAuthStatusLabel()).toBe(
      t("auth.signedIn", { name: "user@example.com" }),
    );
    expect(controller.getAuthStatusLabel()).toContain("user@example.com");
    expect(controller.getRemoteVaultStatusLabel()).toBe(
      t("vault.loaded", { label: "Recovered" }),
    );
    expect(controller.getRemoteVaultStatusLabel()).toContain("Recovered");
    expect(initializeStore).toHaveBeenCalledWith("vault-1", expect.any(AbortSignal));
    expect(startSync).toHaveBeenCalledTimes(1);
  });

  it("resumes an active stored vault without reinitializing the sync store", async () => {
    const plugin = await createConnectedPlugin();
    mockOnlineReadinessRequests();
    mockStoredConnection();
    const initializeStore = vi.spyOn(syncRuntime, "initializeStore").mockResolvedValue();
    vi.spyOn(syncRuntime, "hasStore").mockReturnValueOnce(false).mockReturnValue(true);
    vi.spyOn(syncRuntime, "ensureAutoSyncState").mockResolvedValue();
    const resumeAutoSync = vi.spyOn(syncRuntime, "resumeAutoSync").mockResolvedValue();
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();
    controller.queueAutoSyncResume();
    await flushPromises();

    expect(initializeStore).toHaveBeenCalledTimes(1);
    expect(resumeAutoSync).toHaveBeenCalledTimes(1);
  });

  it("disconnects the remote vault before signing out", async () => {
    const events: string[] = [];
    const plugin = await createConnectedPlugin();
    mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/vaults/vault-1/bootstrap": bootstrapResponse,
      "/v1/auth/sign-out": () => {
        events.push("sign-out");
        return { status: 200, json: {} };
      },
    });
    mockStoredVaultStartup();
    vi.spyOn(syncRuntime, "resetLocalSyncState").mockResolvedValue();
    const detachLocalVaultFromServer = vi
      .spyOn(syncRuntime, "detachLocalVaultFromServer")
      .mockImplementation(async () => {
        events.push("detach");
      });
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();
    await controller.signOutDevice();

    expect(detachLocalVaultFromServer).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["detach", "sign-out"]);
    expect(controller.hasConnectedRemoteVault()).toBe(false);
  });

  it("disconnects locally when the stored remote vault is no longer available", async () => {
    const plugin = await createConnectedPlugin();
    mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/vaults/vault-1/bootstrap": () => ({
        status: 404,
        json: { error: "not_found", message: "vault not found" },
      }),
    });
    mockStoredConnection();
    const resetLocalSyncState = vi.spyOn(syncRuntime, "resetLocalSyncState").mockResolvedValue();
    const startSync = vi.spyOn(syncRuntime, "ensureAutoSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();

    expect(controller.hasConnectedRemoteVault()).toBe(false);
    expect(controller.getRemoteVaultStatusLabel()).toBe(t("vault.notConfigured"));
    expect(controller.getSyncState()).toBe("not_ready");
    expect(resetLocalSyncState).toHaveBeenCalledTimes(1);
    expect(startSync).not.toHaveBeenCalled();
    expect(getNotices()).toContainEqual({
      message: t("vault.remoteRemoved"),
      timeout: undefined,
    });
  });

  it("disconnects locally when sync token issuance can no longer access the active vault", async () => {
    const plugin = await createConnectedPlugin();
    mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/vaults/vault-1/bootstrap": bootstrapResponse,
      "/v1/sync/token": () => ({ status: 403, json: { error: "forbidden", message: "vault access denied" } }),
    });
    mockStoredConnection();
    vi.spyOn(syncRuntime, "readLocalVaultId").mockResolvedValue("local-vault-1");
    vi.spyOn(syncRuntime, "initializeStore").mockResolvedValue();
    vi.spyOn(syncRuntime, "ensureAutoSyncState").mockResolvedValue();
    const resetLocalSyncState = vi.spyOn(syncRuntime, "resetLocalSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();
    await expect(controller.getSyncTokenForActiveRemoteVault()).rejects.toThrow(
      "vault access denied",
    );

    expect(controller.hasConnectedRemoteVault()).toBe(false);
    expect(controller.getSyncState()).toBe("not_ready");
    expect(resetLocalSyncState).toHaveBeenCalledTimes(1);
    expect(getNotices()).toContainEqual({
      message: t("vault.remoteAccessUnavailable"),
      timeout: undefined,
    });
  });
});

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
}
