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
  syncTokenResponse,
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
    const request = mockOnlineReadinessRequests();
    mockStoredConnection();
    vi.spyOn(syncRuntime, "initializeStore").mockResolvedValue();
    const controller = await startPluginController(plugin);

    await expect(new ObsidianAuthSessionTokenStore(plugin).read()).resolves.toBe("stored-token");
    await expect(readStoredRemoteVaultKeySecret(plugin)).resolves.toEqual({
      remoteVaultKey: new Uint8Array(32).fill(1),
    });

    await controller.ensureAutoSyncState();

    expect(controller.getAuthStatusLabel()).toBe(t("auth.signedInDevice"));
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(expect.objectContaining({
      url: "http://127.0.0.1:8787/v1/sync/token",
      headers: expect.objectContaining({ authorization: "Bearer stored-token" }),
    }));
    expect(controller.getRemoteVaultStatusLabel()).toBe("vault-1");
  });

  it.each([401, 403])("retains the stored vault when HTTP %s is followed by a rejected login", async status => {
    const plugin = await createConnectedPlugin();
    const { initializeStore, startSync } = mockStoredVaultStartup();
    const request = mockRequests({
      "/v1/sync/token": () => ({ status, json: { error: status === 401 ? "unauthorized" : "forbidden" } }),
      "/v1/auth/get-session": () => ({ status: 200, json: { user: null } }),
    });
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      expect(request.mock.calls.map(([input]) => new URL((input as { url: string }).url).pathname))
        .toEqual(["/v1/sync/token", "/v1/auth/get-session"]);
      expect(controller.getAuthReadiness().state).toBe("rejected");
      expect(controller.hasConnectedRemoteVault()).toBe(true);
      expect(await readStoredRemoteVaultKeySecret(plugin)).not.toBeNull();
      expect(initializeStore).not.toHaveBeenCalled();
      expect(startSync).not.toHaveBeenCalled();
    } finally { await controller.stop(); }
  });

  it("falls back to session lookup and retries the token after a transient failure", async () => {
    const plugin = await createConnectedPlugin();
    mockStoredVaultStartup();
    vi.spyOn(syncRuntime, "readLocalVaultId").mockResolvedValue("local-vault-1");
    const issue = vi.fn().mockReturnValueOnce({ status: 401, json: { error: "unauthorized" } })
      .mockReturnValue(syncTokenResponse());
    mockRequests({ "/v1/sync/token": issue, "/v1/auth/get-session": sessionResponse });
    const controller = await startPluginController(plugin);
    try {
      expect(controller.getAuthReadiness().state).toBe("verified");
      await controller.ensureAutoSyncState();
      expect((await controller.getSyncTokenForActiveRemoteVault()).token).toBe("sync-token");
      expect(issue).toHaveBeenCalledTimes(2);
    } finally { await controller.stop(); }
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
    const localVaultId = await store.readLocalVaultId();
    try {
      await store.writeSyncConnection({ ...storedConnection(), localVaultId });
      await store.upsertEntry({
        entryId: "entry-1", path: file.path, revision: 1, blobId: "blob", hash: "hash",
        deleted: false, localMtime: 1, localSize: 2, updatedAt: 1,
      });
    } finally {
      await store.close();
    }
    mockOnlineReadinessRequests(localVaultId);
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
            policy: { storageLimitBytes: 1000 },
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
    expect(controller.getRemoteVaultStatusLabel()).toBe("vault-1");
    expect(initializeStore).toHaveBeenCalledWith("vault-1", expect.any(AbortSignal));
    expect(stopAutoSyncAndMarkPaused).toHaveBeenCalledTimes(1);
    expect(startSync).not.toHaveBeenCalled();
  });

  it("refreshes blocked file UI after the stored sync store is initialized", async () => {
    const plugin = await createConnectedPlugin();
    mockOnlineReadinessRequests();
    mockStoredVaultStartup();
    const emitUiEvent = vi.fn();
    const controller = await startPluginController(plugin, { emitUiEvent });
    emitUiEvent.mockClear();
    await controller.ensureAutoSyncState();

    expect(emitUiEvent).toHaveBeenCalledWith({
      type: "blocked-file-changed",
    });
  });

  it("revalidates auth, restores the stored vault, and starts sync after reconnect", async () => {
    let offline = true;
    const plugin = await createConnectedPlugin();
    mockRequests(
      { "/v1/auth/get-session": sessionResponse },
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
    expect(controller.getRemoteVaultStatusLabel()).toBe("vault-1");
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
      "/v1/sync/token": syncTokenResponse,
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

  it("looks up the connected name only on demand and reuses settings data", async () => {
    const plugin = await createConnectedPlugin();
    const request = mockRequests({
      "/v1/sync/token": syncTokenResponse,
      "/v1/vaults": () => ({ status: 200, json: { vaults: [
        { id: "other", name: "Other", organizationId: "personal" },
        { id: "vault-1", name: "Work", organizationId: "team" },
      ] } }),
      "/v1/organizations": () => ({ status: 200, json: { organizations: [{ id: "team", role: "admin" }] } }),
    });
    mockStoredVaultStartup();
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      expect(request).toHaveBeenCalledOnce();
      await controller.showRemoteVaultStatus();
      expect(getNotices().at(-1)?.message).toBe(t("vault.loaded", { label: "Work" }));
      expect(request).toHaveBeenCalledTimes(2);
      await controller.ensureVaultSettings();
      expect(controller.getOrganizationRole()).toBe("admin");
      request.mockClear();
      expect(controller.getRemoteVaultStatusLabel()).toBe("Work");
      await controller.showRemoteVaultStatus();
      expect(request).not.toHaveBeenCalled();
      expect(getNotices().at(-1)?.message).toBe(t("vault.loaded", { label: "Work" }));
    } finally {
      await controller.stop();
    }
  });

  it("keeps the saved connection when the status lookup fails", async () => {
    const plugin = await createConnectedPlugin();
    mockStoredVaultStartup();
    mockRequests({
      "/v1/sync/token": syncTokenResponse,
      "/v1/vaults": () => ({ status: 403, json: { error: "forbidden" } }),
    });
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      await controller.showRemoteVaultStatus();
      expect(getNotices().at(-1)?.message).toBe(t("vault.loaded", { label: "vault-1" }));
      expect(controller.hasConnectedRemoteVault()).toBe(true);
      expect(await readStoredRemoteVaultKeySecret(plugin)).not.toBeNull();
    } finally {
      await controller.stop();
    }
  });

  it("ignores a vault name returned after disconnect", async () => {
    const plugin = await createConnectedPlugin();
    mockStoredVaultStartup();
    vi.spyOn(syncRuntime, "detachLocalVaultFromServer").mockResolvedValue();
    vi.spyOn(syncRuntime, "resetLocalSyncState").mockResolvedValue();
    const reply = Promise.withResolvers<unknown>();
    const started = Promise.withResolvers<void>();
    mockRequests({
      "/v1/sync/token": syncTokenResponse,
      "/v1/vaults": () => { started.resolve(); return reply.promise; },
    });
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      const pending = controller.showRemoteVaultStatus();
      await started.promise;
      await controller.disconnectRemoteVault();
      const notices = [...getNotices()];
      reply.resolve({ status: 200, json: { vaults: [{ id: "vault-1", name: "Old" }] } });
      await pending;
      expect(getNotices()).toEqual(notices);
    } finally {
      await controller.stop();
    }
  });

  it("disconnects locally when sync token issuance can no longer access the active vault", async () => {
    const plugin = await createConnectedPlugin();
    mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/sync/token": () => ({ status: 403, json: { error: "forbidden", message: "vault access denied" } }),
    });
    mockStoredConnection();
    vi.spyOn(syncRuntime, "readLocalVaultId").mockResolvedValue("local-vault-1");
    vi.spyOn(syncRuntime, "initializeStore").mockResolvedValue();
    vi.spyOn(syncRuntime, "ensureAutoSyncState").mockResolvedValue();
    const resetLocalSyncState = vi.spyOn(syncRuntime, "resetLocalSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    await controller.ensureAutoSyncState();
    expect(syncRuntime.initializeStore).not.toHaveBeenCalled();
    expect(syncRuntime.ensureAutoSyncState).not.toHaveBeenCalled();

    expect(controller.hasConnectedRemoteVault()).toBe(false);
    expect(controller.getSyncState()).toBe("not_ready");
    expect(resetLocalSyncState).toHaveBeenCalledTimes(1);
    expect(getNotices()).toContainEqual({
      message: t("vault.remoteAccessUnavailable"),
      timeout: undefined,
    });
  });

  it("retries connection from pending_network, restores the vault, and resumes auto sync", async () => {
    let offline = true;
    const plugin = await createConnectedPlugin();
    const request = mockRequests(
      { "/v1/auth/get-session": sessionResponse },
      () => offline,
    );
    const { initializeStore, startSync } = mockStoredVaultStartup();
    const refreshUi = vi.fn();
    const controller = await startPluginController(plugin, { refreshUi });
    try {
      await controller.ensureAutoSyncState();
      expect(controller.getAuthReadiness().state).toBe("pending_network");
      expect(controller.getSyncState()).toBe("offline");

      offline = false;
      request.mockClear();
      refreshUi.mockClear();
      await Promise.all([controller.retryConnection(), controller.retryConnection()]);

      expect(controller.getAuthReadiness().state).toBe("verified");
      expect(request).toHaveBeenCalledTimes(1);
      expect(initializeStore).toHaveBeenCalledWith("vault-1", expect.any(AbortSignal));
      expect(startSync).toHaveBeenCalledTimes(1);
      expect(refreshUi).toHaveBeenCalled();
    } finally {
      await controller.stop();
    }
  });

  it("reports failed credential deletion offline and keeps the server locked until retry", async () => {
    const plugin = await createConnectedPlugin();
    setRequestUrlMock(vi.fn(async () => { throw new Error("Failed to fetch"); }));
    mockStoredVaultStartup();
    vi.spyOn(syncRuntime, "detachLocalVaultFromServer").mockResolvedValue();
    vi.spyOn(syncRuntime, "resetLocalSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      vi.spyOn(ObsidianAuthSessionTokenStore.prototype, "clear")
        .mockRejectedValueOnce(new Error("Storage unavailable"));
      await controller.signOutDevice();
      expect(getNotices().map(({ message }) => message)).toContain(t("auth.signOutFailed"));
      expect(getNotices().map(({ message }) => message)).not.toContain(t("auth.signedOutLocally"));
      const store = new ObsidianAuthSessionTokenStore(plugin);
      expect(await store.read()).toBe("stored-token");
      await expect(controller.updateApiBaseUrl("https://new.sync.example")).rejects.toThrow(
        "Sign out before changing the API server.",
      );

      await controller.signOutDevice();
      expect(await store.read()).toBe("");
      expect(controller.getAuthReadiness().state).toBe("anonymous");
    } finally {
      await controller.stop();
    }
  });

  it("signs out locally during pending_network even when the server is unreachable and unlocks server URL changes", async () => {
    const plugin = await createConnectedPlugin({ apiBaseUrl: "https://old.sync.example" });
    setRequestUrlMock(
      vi.fn(async (input: unknown) => {
        const url = typeof input === "string" ? input : (input as { url?: string })?.url ?? "";
        if (url === "https://new.sync.example/health") {
          return {
            status: 200,
            json: { ok: true, service: "synch-api", version: "0.8.2" },
          };
        }
        throw new Error("Failed to fetch");
      }),
    );
    mockStoredVaultStartup();
    vi.spyOn(syncRuntime, "detachLocalVaultFromServer").mockRejectedValue(new Error("Failed to fetch"));
    vi.spyOn(syncRuntime, "resetLocalSyncState").mockResolvedValue();
    const controller = await startPluginController(plugin);
    try {
      await controller.ensureAutoSyncState();
      expect(controller.getAuthReadiness().state).toBe("pending_network");
      expect(controller.hasConnectedRemoteVault()).toBe(true);

      await expect(
        controller.updateApiBaseUrl("https://new.sync.example"),
      ).rejects.toThrow("Sign out before changing the API server.");

      await controller.signOutDevice();

      expect(controller.getAuthReadiness().state).toBe("anonymous");
      expect(controller.hasConnectedRemoteVault()).toBe(false);
      expect(await new ObsidianAuthSessionTokenStore(plugin).read()).toBe("");
      expect(await readStoredRemoteVaultKeySecret(plugin)).toBeNull();
      expect(getNotices()).toContainEqual({
        message: t("auth.signedOutLocally"),
        timeout: undefined,
      });

      await controller.updateApiBaseUrl("https://new.sync.example");
      expect(controller.getApiBaseUrl()).toBe("https://new.sync.example");
    } finally {
      await controller.stop();
    }
  });
});

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
}
