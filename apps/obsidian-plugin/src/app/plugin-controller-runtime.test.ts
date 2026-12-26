import { TFile } from "obsidian";
import { afterEach, expect, it, vi } from "bun:test";
import { createDexieSyncStore, readDexieSyncStoreConnection } from "../adapters/dexie-store";
import { readStoredRemoteVaultKeySecret } from "../adapters/remote-vault-device-storage";
import { t } from "../i18n";
import { SYNCH_SETTINGS_KEY } from "../settings/schema";
import { createPeer } from "../../test/sync-peer";
import { createTestPlugin } from "../test-support/test-plugin";
import { getCreatedElements, getNotices, resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { createConnectedPlugin, sessionResponse, startPluginController, storedConnection } from "./__tests__/readiness-helpers";

afterEach(() => {
  vi.unstubAllGlobals();
  resetObsidianMocks();
});

async function openVault(options: {
  note?: string;
  notePath?: string;
  failPauseSave?: boolean;
  storage?: () => Promise<{ storageUsedBytes: number; storageLimitBytes: number }>;
  tokenFailure?: { status: number; json: { error: string } };
  upload?: () => { status: number; json?: { error: string } };
} = {}) {
  const plugin = await createConnectedPlugin({ syncEnabled: true });
  const vault = createTestPlugin().app.vault;
  const files: TFile[] = [];
  if (options.note !== undefined) {
    const path = options.notePath ?? "note.md";
    await vault.adapter.write(path, options.note);
    files.push(Object.assign(new TFile(), { path, stat: await vault.adapter.stat(path) }));
  }
  Object.assign(plugin.app, { vault: Object.assign(vault, {
    getFiles: () => files, readBinary: (file: TFile) => vault.adapter.readBinary(file.path), on: vi.fn(),
  }), workspace: { getLeavesOfType: () => [], getActiveFile: () => files[0] ?? null } });
  const store = await createDexieSyncStore(plugin);
  let localVaultId: string;
  try {
    localVaultId = await store.readLocalVaultId();
    await store.writeSyncConnection({ ...storedConnection(), localVaultId });
  } finally {
    await store.close();
  }

  const tokenRequests = vi.fn(() => options.tokenFailure ?? {
    status: 200, json: { token: "test-token", expiresAt: Math.floor(Date.now() / 1000) + 120, vaultId: "vault-1", localVaultId },
  });
  setRequestUrlMock(async input => {
    const { url, method } = input as { url: string; method: string };
    const path = new URL(url).pathname;
    switch (path) {
      case "/v1/auth/get-session": return sessionResponse();
      case "/v1/sync/token": return tokenRequests();
      case "/v1/vaults/vault-1/storage":
        if (options.storage) return { status: 200, json: await options.storage() };
        return { status: 404, json: {} };
    }
    if (method === "PUT" && path.startsWith("/v1/vaults/vault-1/blobs/") && options.upload) return options.upload();
    throw new Error(`Unexpected request ${method} ${path}`);
  });
  const peer = createPeer();
  const refreshUi = vi.fn();
  const emitUiEvent = vi.fn();
  if (options.failPauseSave) vi.spyOn(plugin, "saveData").mockRejectedValueOnce(new Error("disk full"));
  const controller = await startPluginController(plugin, { refreshUi, emitUiEvent });
  return { plugin, controller, peer, tokenRequests, refreshUi, emitUiEvent };
}

it.each([403, 404])("disconnects on HTTP %s at first sync without opening a socket or changing the note", async status => {
  const { controller, plugin, peer, tokenRequests } = await openVault({
    note: "local edit",
    tokenFailure: { status, json: { error: status === 403 ? "forbidden" : "not_found" } },
  });
  try {
    await controller.ensureAutoSyncState();
    expect(tokenRequests).toHaveBeenCalledOnce();
    expect(peer.sockets).toHaveLength(0);
    expect(controller.hasConnectedRemoteVault()).toBe(false);
    expect(await readStoredRemoteVaultKeySecret(plugin)).toBeNull();
    expect(await plugin.app.vault.adapter.read("note.md")).toBe("local edit");
    expect(getNotices().map(n => n.message)).toContain(
      t(status === 403 ? "vault.remoteAccessUnavailable" : "vault.remoteRemoved"),
    );
  } finally { await controller.stop(); }
});

it.each([403, 404])("keeps the key and local store on a proxy HTTP %s at startup and runtime", async status => {
  const { controller, plugin, peer, tokenRequests } = await openVault({
    note: "local edit", tokenFailure: { status, json: { error: "proxy_error" } },
  });
  try {
    const connection = await readDexieSyncStoreConnection(plugin);
    expect(connection?.remoteVaultId).toBe("vault-1");
    expect(tokenRequests).toHaveBeenCalledOnce();
    tokenRequests.mockClear();
    await controller.ensureAutoSyncState();
    expect(tokenRequests).toHaveBeenCalled();
    expect(peer.sockets).toHaveLength(0);
    expect(controller.hasConnectedRemoteVault()).toBe(true);
    expect(await readStoredRemoteVaultKeySecret(plugin)).not.toBeNull();
    expect(await readDexieSyncStoreConnection(plugin)).toEqual(connection);
    expect(await plugin.app.vault.adapter.read("note.md")).toBe("local edit");
  } finally {
    await controller.stop();
  }
});

it("persists disabled sync, reports server_paused state, and notifies once after the server pauses sync", async () => {
  const { controller, plugin, tokenRequests, peer } = await openVault({
    tokenFailure: { status: 503, json: { error: "sync_paused" } },
  });
  try {
    const key = await readStoredRemoteVaultKeySecret(plugin);
    expect(key).toBeTruthy();
    expect(controller.getSyncState()).toBe("server_paused");
    expect(getNotices().map((notice) => notice.message)).toEqual([t("error.code.sync_paused")]);
    await controller.ensureAutoSyncState();
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({ syncEnabled: false });
    expect(controller.isSyncEnabled()).toBe(false);
    expect(controller.getSyncState()).toBe("server_paused");
    expect(await readStoredRemoteVaultKeySecret(plugin)).toEqual(key);
    tokenRequests.mockClear();
    await controller.ensureAutoSyncState();
    expect(tokenRequests).not.toHaveBeenCalled();
    expect(peer.sockets).toHaveLength(0);
    expect(getNotices().map((notice) => notice.message)).toEqual([t("error.code.sync_paused")]);
  } finally { await controller.stop(); }
});

it("stays paused after a server pause fails to save and allows retrying the write", async () => {
  const { controller, plugin, tokenRequests, peer } = await openVault({
    failPauseSave: true,
    tokenFailure: { status: 503, json: { error: "sync_paused" } },
  });
  try {
    await controller.ensureAutoSyncState();
    expect(controller.isSyncEnabled()).toBe(false);
    expect(controller.hasUnsavedPause()).toBe(true);
    expect(getNotices().map(({ message }) => message)).toContain(t("sync.pauseSaveFailed"));
    tokenRequests.mockClear();
    await controller.ensureAutoSyncState();
    await controller.setSyncEnabled(false);
    expect(tokenRequests).not.toHaveBeenCalled();
    expect(peer.sockets).toHaveLength(0);
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({ syncEnabled: false });
  } finally { await controller.stop(); }
});

it("stops without reconnecting when a live socket closes with 4406", async () => {
  const { controller, plugin, peer, tokenRequests } = await openVault({
    note: "synced note", upload: () => ({ status: 201 }),
  });
  try {
    const key = await readStoredRemoteVaultKeySecret(plugin);
    peer.hello.resolve();
    peer.page.resolve();
    await controller.ensureAutoSyncState();
    expect(controller.getSyncState()).toBe("up_to_date");

    const socket = peer.sockets[0]!;
    socket.emit("close", { code: 4406, reason: "update_required" });
    expect(controller.getSyncState()).toBe("update_required");
    await controller.ensureAutoSyncState();
    await expect(controller.listActiveFileVersions(null, 25, "automatic"))
      .rejects.toThrow(t("plugin.latestAvailable"));
    expect(peer.sockets).toHaveLength(1);
    expect(tokenRequests).toHaveBeenCalledOnce();
    expect(await readStoredRemoteVaultKeySecret(plugin)).toEqual(key);
    expect(getNotices().filter(({ message }) => message === t("plugin.latestAvailable"))).toHaveLength(1);
  } finally {
    await controller.stop();
  }
});

it("records 4406 during paused history and blocks subsequent manual requests", async () => {
  const { controller, peer } = await openVault();
  try {
    await controller.setSyncEnabled(false);
    await controller.ensureAutoSyncState();
    const message = t("plugin.latestAvailable");
    const page = controller.listDeletedFiles(null, 25);
    await peer.helloSent;
    expect(peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" });
    peer.sockets[0]!.emit("close", { code: 4406, reason: "" });

    await expect(page).rejects.toMatchObject({ message, cause: { code: "update_required" } });
    expect(controller.getSyncState()).toBe("update_required");
    expect(controller.isSyncEnabled()).toBe(false);
    await expect(controller.listDeletedFiles(null, 25)).rejects.toThrow(message);
    expect(peer.sockets).toHaveLength(1);
    expect(getNotices().filter(notice => notice.message === message)).toEqual([{ message, timeout: 0 }]);
  } finally {
    await controller.stop();
  }
});

it("pauses on an upload quota rejection and clears the warning after a successful retry", async () => {
  let quotaExceeded = true;
  const upload = vi.fn(() => quotaExceeded ? { status: 413, json: { error: "quota_exceeded" } } : { status: 201 });
  const { controller, plugin, peer, refreshUi } = await openVault({ note: "offline edit", upload });
  const visibleSyncSettings: boolean[] = [];
  refreshUi.mockImplementation(() => { visibleSyncSettings.push(controller.isSyncEnabled()); });
  peer.hello.resolve();
  peer.page.resolve();
  try {
    const openedSettings: string[] = [];
    (plugin.app as unknown as { setting?: { open: () => void; openTabById: (id: string) => void } }).setting = {
      open: () => openedSettings.push("open"),
      openTabById: (id) => openedSettings.push(id),
    };
    await controller.ensureAutoSyncState();
    expect(getNotices().map(notice => notice.message)).toContain(t("storage.quotaExceeded"));
    const openSettingsAction = getCreatedElements().find(
      (element) => element.tag === "button" && element.text === t("storage.openSettings"),
    );
    expect(openSettingsAction).toBeDefined();
    expect(
      getCreatedElements().find(
        (element) => element.tag === "button" && element.text === t("subscription.upgrade"),
      ),
    ).toBeUndefined();
    openSettingsAction?.click();
    expect(openedSettings).toEqual(["open", plugin.manifest.id]);
    expect(controller.getStorageDisplayState()).toBe("needs_more_storage");
    expect(visibleSyncSettings).toContain(false);
    expect(upload).toHaveBeenCalledOnce();
    expect(controller.isSyncEnabled()).toBe(false);
    expect(plugin.savedData?.[SYNCH_SETTINGS_KEY]).toMatchObject({ syncEnabled: false });
    expect(plugin.savedData?.storageIssue).toBeUndefined();

    quotaExceeded = false;
    await controller.setSyncEnabled(true);
    expect(controller.getSyncState()).toBe("up_to_date");
    expect(upload).toHaveBeenCalledTimes(2);
    expect(controller.getStorageDisplayState()).toBe("normal");
  } finally { await controller.stop(); }
});

it("checks live storage after a paused purge and ignores an older response", async () => {
  const stale = Promise.withResolvers<{ storageUsedBytes: number; storageLimitBytes: number }>();
  const storage = vi.fn(async () => ({ storageUsedBytes: 60, storageLimitBytes: 100 }))
    .mockImplementationOnce(() => stale.promise)
    .mockResolvedValueOnce({ storageUsedBytes: 100, storageLimitBytes: 100 });
  const { controller, peer } = await openVault({
    note: "offline edit", storage, upload: () => ({ status: 413, json: { error: "quota_exceeded" } }),
  });
  peer.hello.resolve();
  peer.page.resolve();
  try {
    await controller.ensureAutoSyncState();
    expect(storage).toHaveBeenCalledOnce();
    const purge = controller.purgeDeletedFiles([{ entryId: "entry-1", revision: 2, path: "old.md", deletedAt: 1 }]);
    await expect.poll(() => peer.sockets.at(-1)?.sent.length).toBe(2);
    const socket = peer.sockets.at(-1)!;
    const frame = socket.sentMessageAt(1);
    expect(frame.type).toBe("purge_deleted_entries");
    vi.useFakeTimers();
    socket.emitMessage({
      type: "deleted_entries_purged", requestId: frame.requestId,
      results: [{ entryId: "entry-1", status: "accepted" }],
    });
    expect((await purge).purged).toBe(1);
    expect(storage).toHaveBeenCalledTimes(2);
    stale.resolve({ storageUsedBytes: 80, storageLimitBytes: 100 });
    await vi.advanceTimersByTimeAsync(34_999);
    expect(controller.getStorageStatus()?.storageUsedBytes).toBe(100);
    await vi.advanceTimersByTimeAsync(1);
    expect(storage).toHaveBeenCalledTimes(3);
    expect(controller.getStorageStatus()).toEqual({ storageUsedBytes: 60, storageLimitBytes: 100 });
    expect(controller.isSyncEnabled()).toBe(false);
    storage.mockRejectedValueOnce(new Error("offline"));
    await controller.refreshPausedStorage();
    expect(controller.getStorageStatus()).toBeNull();
  } finally {
    vi.useRealTimers();
    await controller.stop();
  }
});

it("includes an Upgrade button in the over-quota notice for official cloud billing managers", async () => {
  let switchToOfficialCloud = () => {};
  const upload = vi.fn(() => {
    switchToOfficialCloud();
    return { status: 413, json: { error: "quota_exceeded" } };
  });
  const { controller, peer } = await openVault({ note: "offline edit", upload });
  const openUpgradePage = vi.spyOn(controller, "openUpgradePage").mockImplementation(() => {});
  switchToOfficialCloud = () => {
    vi.spyOn(controller, "getApiBaseUrl").mockReturnValue("https://api.synch.run");
  };
  vi.spyOn(controller, "getOrganizationRole").mockReturnValue("admin");
  peer.hello.resolve();
  peer.page.resolve();
  try {
    await controller.ensureAutoSyncState();
    expect(getNotices().map((notice) => notice.message)).toContain(t("storage.quotaExceeded"));
    const upgradeAction = getCreatedElements().find(
      (element) => element.tag === "button" && element.text === t("subscription.upgrade"),
    );
    expect(upgradeAction).toBeDefined();
    upgradeAction?.click();
    expect(openUpgradePage).toHaveBeenCalledTimes(1);
  } finally { await controller.stop(); }
});

it("publishes granular UI events for a sync that discovers an incompatible path", async () => {
  const { controller, peer, emitUiEvent, refreshUi } = await openVault({ note: "note", notePath: "a:b.md" });
  const started = controller.ensureAutoSyncState();
  try {
    await peer.helloSent;
    expect(peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" });
    refreshUi.mockClear();
    emitUiEvent.mockClear();
    peer.hello.resolve();
    peer.page.resolve();
    await started;
    expect(await controller.listBlockedSyncFiles()).toMatchObject([{ path: "a:b.md" }]);
    expect(emitUiEvent).toHaveBeenCalledWith({ type: "sync-status-changed" });
    expect(emitUiEvent).toHaveBeenCalledWith({ type: "storage-status-changed" });
    expect(emitUiEvent).toHaveBeenCalledWith({ type: "blocked-file-changed" });
    expect(refreshUi).not.toHaveBeenCalled();
  } finally {
    peer.hello.resolve();
    peer.page.resolve();
    await started;
    await controller.stop();
  }
});
