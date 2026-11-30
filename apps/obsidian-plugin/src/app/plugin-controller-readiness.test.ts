import { TFile, WorkspaceLeaf } from "obsidian";
import { SyncEngine } from "@synch/sync-client/engine";
import { createDexieSyncStore } from "../adapters/dexie-store";
import { SynchVersionHistoryView } from "../ui/version-history/version-history-view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  initializePluginController,
  createConnectedPlugin,
  mockOnlineReadinessRequests,
  storedConnection,
} from "./__tests__/readiness-helpers";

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
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    vi.spyOn(SyncController.prototype, "initializeStore").mockResolvedValue();
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);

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
        const { type, requestId } = JSON.parse(data);
        const reply = (body: object) => this.dispatchEvent(new MessageEvent("message", {
          data: JSON.stringify({ ...body, requestId }),
        }));
        if (type === "hello") {
          queueMicrotask(() => reply({ type: "hello_ack", cursor: 0,
            policy: { storageLimitBytes: 1000, maxFileSizeBytes: 100 },
            storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000 } }));
        } else if (type === "list_entry_versions") {
          pageRequested.resolve();
          void sendPage.promise.then(() => reply({ type: "entry_versions_listed", versions: [], hasMore: false, nextBefore: null }));
        }
      }
      close(): void {
        this.dispatchEvent(new Event("close"));
      }
    }
    vi.stubGlobal("WebSocket", HistorySocket);
    const list = vi.spyOn(SyncEngine.prototype, "listEntryVersionsForPath");
    const controller = new SynchPluginController({ plugin, refreshUi: vi.fn() });
    try {
      await initializePluginController(controller);
      const view = new SynchVersionHistoryView(leaf, controller);
      leaf.view = view;
      await view.onOpen();
      await controller.ensureAutoSyncState();
      await vi.waitFor(() => expect(getCreatedElementTexts()).toContain(t("sync.paused")));
      expect(controller.isSyncEnabled()).toBe(false);
      expect(list).not.toHaveBeenCalled();
      expect(openSocket).not.toHaveBeenCalled();

      const page = view.refresh("manual");
      await pageRequested.promise;
      const pause = vi.spyOn(SyncController.prototype, "stopAutoSyncAndMarkPaused");
      controller.queueAutoSyncResume();
      await vi.waitFor(() => expect(pause).toHaveBeenCalledOnce());
      sendPage.resolve();
      await page;
      expect(getCreatedElementTexts()).toContain(t("version.empty"));
      list.mockResolvedValue(null);
      expect(list).toHaveBeenCalledExactlyOnceWith(file.path, null, 25);
      expect(controller.isSyncEnabled()).toBe(false);
      await view.refresh();
      expect(list).toHaveBeenCalledOnce();

      vi.spyOn(SyncController.prototype, "ensureAutoSyncState").mockResolvedValue();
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
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    const initializeStore = vi
      .spyOn(SyncController.prototype, "initializeStore")
      .mockResolvedValue();
    const startSync = vi
      .spyOn(SyncController.prototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);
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
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    const initializeStore = vi
      .spyOn(SyncController.prototype, "initializeStore")
      .mockResolvedValue();
    const startSync = vi
      .spyOn(SyncController.prototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const stopAutoSyncAndMarkPaused = vi
      .spyOn(SyncController.prototype, "stopAutoSyncAndMarkPaused")
      .mockImplementation(() => {});
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);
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
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    vi.spyOn(SyncController.prototype, "initializeStore").mockResolvedValue();
    vi.spyOn(SyncController.prototype, "ensureAutoSyncState").mockResolvedValue();
    const emitUiEvent = vi.fn();
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
      emitUiEvent,
    });

    await initializePluginController(controller);
    emitUiEvent.mockClear();
    await controller.ensureAutoSyncState();

    expect(emitUiEvent).toHaveBeenCalledWith({
      type: "file-size-blocked-changed",
    });
  });

  it("revalidates auth, restores the stored vault, and starts sync after reconnect", async () => {
    let offline = true;
    const plugin = await createConnectedPlugin();
    const request = vi.fn(async (input: unknown) => {
      if (offline) {
        throw new Error("Failed to fetch");
      }

      const url = String((input as { url?: string }).url ?? "");
      if (url.endsWith("/api/auth/get-session")) {
        return {
          status: 200,
          json: {
            session: { id: "session-1" },
            user: {
              id: "user-1",
              email: "user@example.com",
              name: "User One",
            },
          },
        };
      }

      if (url.endsWith("/v1/vaults/vault-1/bootstrap")) {
        return {
          status: 200,
          json: {
            vault: {
              id: "vault-1",
              name: "Recovered",
              activeKeyVersion: 1,
              createdAt: "2026-04-22T00:00:00.000Z",
            },
            wrappers: [],
          },
        };
      }

      throw new Error(`unexpected request ${url}`);
    });
    setRequestUrlMock(request);
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    const initializeStore = vi
      .spyOn(SyncController.prototype, "initializeStore")
      .mockResolvedValue();
    const startSync = vi
      .spyOn(SyncController.prototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);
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
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    const initializeStore = vi
      .spyOn(SyncController.prototype, "initializeStore")
      .mockResolvedValue();
    vi.spyOn(SyncController.prototype, "hasStore")
      .mockReturnValueOnce(false)
      .mockReturnValue(true);
    vi.spyOn(SyncController.prototype, "ensureAutoSyncState").mockResolvedValue();
    const resumeAutoSync = vi
      .spyOn(SyncController.prototype, "resumeAutoSync")
      .mockResolvedValue();
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);
    await controller.ensureAutoSyncState();
    controller.queueAutoSyncResume();
    await flushPromises();

    expect(initializeStore).toHaveBeenCalledTimes(1);
    expect(resumeAutoSync).toHaveBeenCalledTimes(1);
  });

  it("disconnects the remote vault before signing out", async () => {
    const events: string[] = [];
    const plugin = await createConnectedPlugin();
    const request = vi.fn(async (input: unknown) => {
      const url = String((input as { url?: string }).url ?? "");
      if (url.endsWith("/api/auth/get-session")) {
        return {
          status: 200,
          json: {
            session: { id: "session-1" },
            user: {
              id: "user-1",
              email: "user@example.com",
              name: "User One",
            },
          },
        };
      }

      if (url.endsWith("/v1/vaults/vault-1/bootstrap")) {
        return {
          status: 200,
          json: {
            vault: {
              id: "vault-1",
              name: "Recovered",
              activeKeyVersion: 1,
              createdAt: "2026-04-22T00:00:00.000Z",
            },
            wrappers: [],
          },
        };
      }

      if (url.endsWith("/api/auth/sign-out")) {
        events.push("sign-out");
        return {
          status: 200,
          json: {},
        };
      }

      throw new Error(`unexpected request ${url}`);
    });
    setRequestUrlMock(request);
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    vi.spyOn(SyncController.prototype, "initializeStore").mockResolvedValue();
    vi.spyOn(SyncController.prototype, "ensureAutoSyncState").mockResolvedValue();
    vi.spyOn(SyncController.prototype, "resetLocalSyncState").mockResolvedValue();
    const detachLocalVaultFromServer = vi
      .spyOn(SyncController.prototype, "detachLocalVaultFromServer")
      .mockImplementation(async () => {
        events.push("detach");
      });
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);
    await controller.ensureAutoSyncState();
    await controller.signOutDevice();

    expect(detachLocalVaultFromServer).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["detach", "sign-out"]);
    expect(controller.hasConnectedRemoteVault()).toBe(false);
  });

  it("disconnects locally when the stored remote vault is no longer available", async () => {
    const plugin = await createConnectedPlugin();
    setRequestUrlMock(
      vi.fn(async (input: unknown) => {
        const url = String((input as { url?: string }).url ?? "");
        if (url.endsWith("/api/auth/get-session")) {
          return {
            status: 200,
            json: {
              session: { id: "session-1" },
              user: {
                id: "user-1",
                email: "user@example.com",
                name: "User One",
              },
            },
          };
        }

        if (url.endsWith("/v1/vaults/vault-1/bootstrap")) {
          return {
            status: 404,
            json: {
              error: "not_found",
              message: "vault not found",
            },
          };
        }

        throw new Error(`unexpected request ${url}`);
      }),
    );
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    const resetLocalSyncState = vi
      .spyOn(SyncController.prototype, "resetLocalSyncState")
      .mockResolvedValue();
    const startSync = vi
      .spyOn(SyncController.prototype, "ensureAutoSyncState")
      .mockResolvedValue();
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);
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
    const request = vi.fn(async (input: unknown) => {
      const url = String((input as { url?: string }).url ?? "");
      if (url.endsWith("/api/auth/get-session")) {
        return {
          status: 200,
          json: {
            session: { id: "session-1" },
            user: {
              id: "user-1",
              email: "user@example.com",
              name: "User One",
            },
          },
        };
      }

      if (url.endsWith("/v1/vaults/vault-1/bootstrap")) {
        return {
          status: 200,
          json: {
            vault: {
              id: "vault-1",
              name: "Recovered",
              activeKeyVersion: 1,
              createdAt: "2026-04-22T00:00:00.000Z",
            },
            wrappers: [],
          },
        };
      }

      if (url.endsWith("/v1/sync/token")) {
        return {
          status: 403,
          json: {
            error: "forbidden",
            message: "vault access denied",
          },
        };
      }

      throw new Error(`unexpected request ${url}`);
    });
    setRequestUrlMock(request);
    vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(
      storedConnection(),
    );
    vi.spyOn(SyncController.prototype, "readLocalVaultId").mockResolvedValue(
      "local-vault-1",
    );
    vi.spyOn(SyncController.prototype, "initializeStore").mockResolvedValue();
    vi.spyOn(SyncController.prototype, "ensureAutoSyncState").mockResolvedValue();
    const resetLocalSyncState = vi
      .spyOn(SyncController.prototype, "resetLocalSyncState")
      .mockResolvedValue();
    const controller = new SynchPluginController({
      plugin,
      refreshUi: vi.fn(),
    });

    await initializePluginController(controller);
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
