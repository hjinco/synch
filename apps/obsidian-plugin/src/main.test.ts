import type { Command } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";
import { ObsidianSyncDiagnostics } from "./adapters/sync-diagnostics";
import { ObsidianAuthSessionTokenStore } from "./adapters/auth-session-storage";
import { writeStoredRemoteVaultKeySecret } from "./adapters/remote-vault-device-storage";
import { storedConnection } from "./app/__tests__/readiness-helpers";
import { SyncController } from "./app/sync-controller";
import { t } from "./i18n";
import SynchPlugin from "./main";
import {
  createMockPlugin, getNotices, MockSettingElement, resetObsidianMocks, setRequestUrlMock,
} from "./test-stubs/obsidian";
import type { SynchSettingTab } from "./ui/settings/settings-tab";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetObsidianMocks();
});

async function loadPlugin() {
  const host = createMockPlugin();
  const plugin = new SynchPlugin(host.app, host.manifest);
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
  vi.spyOn(SyncController.prototype, "readStoredConnection").mockResolvedValue(storedConnection());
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

it.each([
  { unload: false, response: incompatible, notices: 1 },
  { unload: true, response: incompatible, notices: 0 },
  { unload: true, response: compatible, notices: 0 },
])("does not start sync after unload or a required update ($unload, $notices notices)", async ({ unload, response, notices }) => {
  const app = await loadPlugin();
  app.layout.resolve();
  const manual = app.syncNow();
  app.auth.resolve(verified);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(app.paths).toHaveLength(2);
  if (unload) {
    app.plugin.onunload();
    await manual;
  }

  app.version.resolve(response);
  await manual;
  expect(app.autoSync).not.toHaveBeenCalled();
  expect(app.manualSync).not.toHaveBeenCalled();
  expect(app.openStore).not.toHaveBeenCalled();
  expect(getNotices()).toHaveLength(notices);
  if (!unload) app.plugin.onunload();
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
