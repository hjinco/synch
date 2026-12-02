import type { Command } from "obsidian";
import { afterEach, assert, expect, it, vi } from "vitest";
import { ObsidianSyncDiagnostics } from "./adapters/sync-diagnostics";
import { ObsidianAuthSessionTokenStore } from "./adapters/auth-session-storage";
import { writeStoredRemoteVaultKeySecret } from "./adapters/remote-vault-device-storage";
import { bootstrapResponse, storedConnection } from "./app/__tests__/readiness-helpers";
import { SynchPluginController } from "./app/plugin-controller";
import { SyncController } from "./app/sync-controller";
import { t } from "./i18n";
import SynchPlugin from "./main";
import { SYNCH_SETTINGS_KEY } from "./settings/schema";
import {
  createMockPlugin, getCreatedElements, getNotices, MockSettingElement, resetObsidianMocks, setRequestUrlMock,
} from "./test-stubs/obsidian";
import type { SynchSettingTab } from "./ui/settings/settings-tab";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetObsidianMocks();
});

async function loadPlugin({ syncEnabled = true, connected = true } = {}) {
  const host = createMockPlugin();
  const plugin = new SynchPlugin(host.app, host.manifest);
  vi.spyOn(plugin, "loadData").mockResolvedValue({ [SYNCH_SETTINGS_KEY]: { syncEnabled } });
  const layout = Promise.withResolvers<void>();
  const workspace = {
    onLayoutReady: (callback: () => void) => { void layout.promise.then(callback); },
    on: vi.fn(),
    getLeavesOfType: () => [],
    ensureSideLeaf: vi.fn(),
  };
  Object.assign(plugin.app, { workspace, vault: { configDir: ".obsidian", on: vi.fn() } });
  const addStatusBarItem = vi.fn(() => Object.assign(new MockSettingElement(), { removeAttribute: vi.fn() }));
  const addSettingTab = vi.fn<(tab: SynchSettingTab) => void>();
  const addCommand = vi.fn((command: Command) => command);
  Object.assign(plugin, { registerView: vi.fn(), registerDomEvent: vi.fn(), addStatusBarItem, addSettingTab, addCommand });
  vi.stubGlobal("activeDocument", { visibilityState: "visible" });

  await new ObsidianAuthSessionTokenStore(plugin).write("stored-token");
  await writeStoredRemoteVaultKeySecret(plugin, { remoteVaultKey: new Uint8Array(32) });
  vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(connected ? storedConnection() : null);
  const openStore = vi.spyOn(SyncController.prototype, "initializeStore").mockResolvedValue();
  const autoSync = vi.spyOn(SyncController.prototype, "ensureAutoSyncState").mockResolvedValue();
  const manualSync = vi.spyOn(SyncController.prototype, "syncNow").mockResolvedValue();

  const version = Promise.withResolvers<unknown>();
  const auth = Promise.withResolvers<unknown>();
  const bootstrap = Promise.withResolvers<unknown>();
  const paths: string[] = [];
  setRequestUrlMock(async (input) => {
    const path = new URL((input as { url: string }).url).pathname;
    paths.push(path);
    switch (path) {
      case "/v1/obsidian-plugin/version-check": return version.promise;
      case "/api/auth/get-session": return auth.promise;
      case "/v1/vaults/vault-1/bootstrap": return bootstrap.promise;
      default: throw new Error(`Unexpected startup request: ${path}`);
    }
  });

  await plugin.onload();
  const syncNow = addCommand.mock.calls.map(([cmd]) => cmd).find(cmd => cmd.id === "sync-now")?.callback;
  if (!syncNow) throw new Error("Missing sync command");
  expect(addStatusBarItem).toHaveBeenCalledOnce();
  expect(addCommand.mock.calls.map(([cmd]) => cmd.id)).not.toContain("disconnect-vault");
  expect(addSettingTab.mock.calls[0]?.[0].getSettingDefinitions()).toEqual([
    { name: t("authentication"), desc: t("loading") },
  ]);
  expect(paths).toEqual(["/v1/obsidian-plugin/version-check", "/api/auth/get-session"]);
  return { plugin, addCommand, layout, version, auth, bootstrap, paths, openStore, autoSync, manualSync, syncNow };
}

const verified = { status: 200, json: { user: { id: "user", email: "test@example.com" } } };
const compatible = { status: 200, json: { status: "ok", minVersion: "0.0.1", apiMajor: 1 } };
const incompatible = { ...compatible, json: { ...compatible.json, apiMajor: 2 } };

const startupNotice = { message: t("sync.state.syncing"), timeout: 0 };

it("shows the startup notice before layout and hides it when the first sync finishes", async () => {
  const app = await loadPlugin();
  const transfer = Promise.withResolvers<void>();
  app.autoSync.mockReturnValue(transfer.promise);
  try {
    expect(getNotices()).toEqual([startupNotice]);
    expect(getCreatedElements().filter(el => el.classes.includes("synch-sync-spinner"))).toEqual([
      expect.objectContaining({ attributes: { "aria-hidden": "true", "data-icon": "loader-circle" } }),
    ]);
    app.layout.resolve();
    app.auth.resolve(verified);
    app.version.resolve(compatible);
    app.bootstrap.resolve(bootstrapResponse());
    await vi.waitFor(() => expect(app.autoSync).toHaveBeenCalledOnce());
    expect(getNotices()).toEqual([startupNotice]);
    transfer.resolve();
    await vi.waitFor(() => expect(getNotices()).toEqual([]));
  } finally {
    transfer.resolve();
    app.plugin.onunload();
  }
});

it("keeps the notice while realtime sync is still transferring after startup", async () => {
  const app = await loadPlugin();
  const state = vi.spyOn(SyncController.prototype, "getSyncState").mockReturnValue("syncing");
  const initialized = vi.spyOn(SynchPluginController.prototype, "finishVersionHistoryStartup");
  try {
    app.layout.resolve();
    app.auth.resolve(verified);
    app.version.resolve(compatible);
    app.bootstrap.resolve(bootstrapResponse());
    await vi.waitFor(() => expect(initialized).toHaveBeenCalledOnce());
    expect(getNotices()).toEqual([startupNotice]);

    state.mockRestore();
    const runtime = app.autoSync.mock.contexts[0];
    assert.instanceOf(runtime, SyncController);
    runtime.markOffline();
    expect(getNotices()).toEqual([]);
  } finally {
    app.plugin.onunload();
  }
});

it.each([{ syncEnabled: false }, { connected: false }])("skips the startup notice with %o", async (options) => {
  const app = await loadPlugin(options);
  try {
    expect(getNotices()).toEqual([]);
  } finally {
    app.plugin.onunload();
  }
});

it("captures vault renames when the layout is ready even while local settings are loading", async () => {
  const host = createMockPlugin();
  const plugin = new SynchPlugin(host.app, host.manifest);
  const localSettings = Promise.withResolvers<unknown>();
  const listen = vi.fn();
  Object.assign(plugin.app, {
    workspace: { onLayoutReady: (callback: () => void) => callback() },
    vault: { configDir: ".obsidian", on: listen },
  });
  Object.assign(plugin, { registerView: vi.fn(), loadData: () => localSettings.promise });
  const loaded = plugin.onload();
  try {
    expect(listen).toHaveBeenCalledWith("rename", expect.any(Function));
  } finally {
    plugin.onunload();
    localSettings.resolve(null);
    await loaded;
  }
});

it("loads the UI with both requests pending and shares vault restoration with a queued manual sync", async () => {
  const history = Promise.withResolvers<void>();
  vi.spyOn(ObsidianSyncDiagnostics.prototype, "initialize").mockReturnValue(history.promise);
  const app = await loadPlugin();
  history.resolve();
  const manual = app.syncNow();
  app.auth.resolve(verified);
  app.version.resolve(compatible);
  // The vault index is still loading. No manual scan or bootstrap may start.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(app.paths).toHaveLength(2);
  app.layout.resolve();
  await vi.waitFor(() => expect(app.paths).toContain("/v1/vaults/vault-1/bootstrap"));
  app.bootstrap.resolve({
    status: 200, json: { vault: { id: "vault-1", name: "Test", activeKeyVersion: 1 }, wrappers: [] },
  });
  await manual;
  expect(app.paths).toHaveLength(3);
  expect(app.openStore).toHaveBeenCalledOnce();
  expect(app.manualSync).toHaveBeenCalledOnce();
  expect(app.autoSync).toHaveBeenCalledOnce();
  expect(app.addCommand.mock.calls.map(([cmd]) => cmd.id)).toContain("disconnect-vault");
  app.plugin.onunload();
});

it("replaces the startup spinner with the compatibility warning while authentication is pending", async () => {
  const app = await loadPlugin();
  const warning = { message: t("plugin.serverIncompatible"), timeout: 0 };
  try {
    app.layout.resolve();
    const manual = app.syncNow();
    app.version.resolve(incompatible);
    await vi.waitFor(() => expect(getNotices()).toEqual([warning]));

    app.auth.resolve(verified);
    await manual;
    expect(app.autoSync).not.toHaveBeenCalled();
    expect(app.manualSync).not.toHaveBeenCalled();
    expect(app.openStore).not.toHaveBeenCalled();
    expect(getNotices()).toEqual([warning]);
  } finally {
    app.plugin.onunload();
  }
});

it.each([incompatible, compatible])("ignores a version response after unload", async (response) => {
  const app = await loadPlugin();
  app.layout.resolve();
  const manual = app.syncNow();
  app.auth.resolve(verified);
  app.plugin.onunload();
  await manual;
  app.version.resolve(response);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(app.autoSync).not.toHaveBeenCalled();
  expect(app.manualSync).not.toHaveBeenCalled();
  expect(app.openStore).not.toHaveBeenCalled();
  expect(getNotices()).toEqual([]);
});

it("ignores a vault restore response received after unload", async () => {
  const app = await loadPlugin();
  app.layout.resolve();
  app.auth.resolve(verified);
  app.version.resolve(compatible);
  const manual = app.syncNow();
  await vi.waitFor(() => expect(app.paths).toContain("/v1/vaults/vault-1/bootstrap"));
  app.plugin.onunload();
  app.bootstrap.resolve({ status: 404, json: { error: "not_found" } });
  await manual;
  expect(app.openStore).not.toHaveBeenCalled();
  expect(app.autoSync).not.toHaveBeenCalled();
  expect(getNotices()).toEqual([]);
});
