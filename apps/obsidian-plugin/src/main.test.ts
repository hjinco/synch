// @vitest-environment jsdom
import { MockWebSocket } from "@synch/sync-runtime/testing/integration";
import type { Command } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";
import { ObsidianSyncDiagnostics } from "./adapters/sync-diagnostics";
import { ObsidianAuthSessionTokenStore } from "./adapters/auth-session-storage";
import { writeStoredRemoteVaultKeySecret } from "./adapters/remote-vault-device-storage";
import { createDexieSyncStore } from "./adapters/dexie-store";
import { bootstrapResponse, storedConnection } from "./app/__tests__/readiness-helpers";
import { createTestPlugin } from "./test-support/test-plugin";
import { t } from "./i18n";
import SynchPlugin from "./main";
import { SYNCH_SETTINGS_KEY } from "./settings/schema";
import {
  createMockPlugin, getCreatedElements, getNotices, resetObsidianMocks, setRequestUrlMock,
} from "./test-stubs/obsidian";
import type { SynchSettingTab } from "./ui/settings/settings-tab";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetObsidianMocks();
});

function createPlugin() {
  const host = createMockPlugin();
  return new SynchPlugin(host.app, host.manifest);
}

function createPeer(cursor: number) {
  const sockets: MockWebSocket[] = [];
  const hello = Promise.withResolvers<void>();
  const page = Promise.withResolvers<void>();
  class PeerSocket extends MockWebSocket {
    constructor() {
      super();
      sockets.push(this);
      this.onSend = frame => {
        if (frame.type === "hello") {
          void hello.promise.then(() => this.emitMessage({
            type: "hello_ack", requestId: frame.requestId, cursor,
            policy: { storageLimitBytes: 1000000, maxFileSizeBytes: 100000 },
            storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000000 },
          }));
        } else if (frame.type === "list_entry_states") {
          void page.promise.then(() => this.emitMessage({
            type: "entry_states_listed", requestId: frame.requestId, targetCursor: cursor,
            totalEntries: 0, entries: [], hasMore: false, nextAfter: null,
          }));
        }
      };
      queueMicrotask(() => this.emit("open", undefined));
    }
  }
  vi.stubGlobal("WebSocket", PeerSocket);
  return { sockets, hello, page };
}

async function loadPlugin({ syncEnabled = true, connected = true, plugin = createPlugin(), cursor = 0 } = {}) {
  vi.spyOn(plugin, "loadData").mockResolvedValue({ [SYNCH_SETTINGS_KEY]: { syncEnabled } });
  const layout = Promise.withResolvers<void>();
  const workspace = {
    onLayoutReady: (callback: () => void) => { void layout.promise.then(callback); },
    on: vi.fn(),
    getLeavesOfType: () => [],
    ensureSideLeaf: vi.fn(),
  };
  const vault = createTestPlugin().app.vault;
  Object.assign(plugin.app, { workspace, vault: Object.assign(vault, { on: vi.fn() }) });
  const statusBar = createEl("div");
  const addStatusBarItem = vi.fn(() => statusBar);
  const addSettingTab = vi.fn<(tab: SynchSettingTab) => void>();
  const addCommand = vi.fn((command: Command) => command);
  Object.assign(plugin, { registerView: vi.fn(), registerDomEvent: vi.fn(), addStatusBarItem, addSettingTab, addCommand });
  vi.stubGlobal("activeDocument", { visibilityState: "visible" });

  await new ObsidianAuthSessionTokenStore(plugin).write("stored-token");
  await writeStoredRemoteVaultKeySecret(plugin, { remoteVaultKey: new Uint8Array(32) });
  let localVaultId: string | undefined;
  if (connected) {
    const store = await createDexieSyncStore(plugin);
    try {
      localVaultId = await store.readLocalVaultId();
      await store.writeSyncConnection({ ...storedConnection(), localVaultId });
    } finally {
      await store.close();
    }
  }

  const peer = createPeer(cursor);
  const version = Promise.withResolvers<unknown>();
  const auth = Promise.withResolvers<unknown>();
  const bootstrap = Promise.withResolvers<unknown>();
  const paths: string[] = [];
  setRequestUrlMock(async (input) => {
    const path = new URL((input as { url: string }).url).pathname;
    paths.push(path);
    switch (path) {
      case "/v1/obsidian-plugin/version-check": return version.promise;
      case "/v1/auth/get-session": return auth.promise;
      case "/v1/vaults/vault-1/bootstrap": return bootstrap.promise;
      case "/v1/sync/token": return {
        status: 200,
        json: { token: "test-token", expiresAt: Math.floor(Date.now() / 1000) + 120, vaultId: "vault-1", localVaultId },
      };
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
  expect(paths).toEqual(["/v1/obsidian-plugin/version-check", "/v1/auth/get-session"]);
  return { plugin, statusBar, addCommand, layout, version, auth, bootstrap, paths, peer, syncNow };
}

const verified = { status: 200, json: { user: { id: "user", email: "test@example.com" } } };
const compatible = { status: 200, json: { status: "ok", minVersion: "0.0.1", apiMajor: 1 } };
const incompatible = { ...compatible, json: { ...compatible.json, apiMajor: 2 } };

const startupNotice = { message: t("sync.state.syncing"), timeout: 0 };

it("shows the startup notice before layout and hides it when the first sync finishes", async () => {
  const app = await loadPlugin();
  try {
    expect(getNotices()).toEqual([startupNotice]);
    expect(getCreatedElements().filter(el => el.classes.includes("synch-sync-spinner"))).toEqual([
      expect.objectContaining({ attributes: { "aria-hidden": "true", "data-icon": "loader-circle" } }),
    ]);
    app.layout.resolve();
    app.auth.resolve(verified);
    app.version.resolve(compatible);
    app.bootstrap.resolve(bootstrapResponse());
    await vi.waitFor(() => expect(app.peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" }));
    expect(getNotices()).toEqual([startupNotice]);
    app.peer.hello.resolve();
    app.peer.page.resolve();
    await vi.waitFor(() => expect(getNotices()).toEqual([]));
  } finally {
    app.peer.hello.resolve();
    app.peer.page.resolve();
    app.plugin.onunload();
  }
});

it("keeps the notice during realtime transfer after startup and hides it when sync goes offline", async () => {
  const app = await loadPlugin({ cursor: 1 });
  app.peer.hello.resolve();
  try {
    app.layout.resolve();
    app.auth.resolve(verified);
    app.version.resolve(compatible);
    app.bootstrap.resolve(bootstrapResponse());
    await vi.waitFor(() => expect(app.statusBar.getAttribute("aria-label")).toContain(t("sync.downloading")));
    expect(getNotices()).toEqual([startupNotice]);

    app.peer.sockets[0]!.emit("close", { code: 1006, reason: "network lost" });
    await vi.waitFor(() => expect(getNotices()).toEqual([]));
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
  const plugin = createPlugin();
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
  const plugin = createPlugin();
  const previous = new ObsidianSyncDiagnostics(plugin);
  await previous.initialize();
  const closing = previous.close(history.promise);
  const app = await loadPlugin({ plugin });
  history.resolve();
  await closing;
  app.peer.hello.resolve();
  app.peer.page.resolve();
  let manualFinished = false;
  const manual = Promise.resolve(app.syncNow()).then(() => { manualFinished = true; });
  app.auth.resolve(verified);
  app.version.resolve(compatible);
  // The vault index is still loading. No manual scan or bootstrap may start.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(app.paths).toHaveLength(2);
  app.layout.resolve();
  await vi.waitFor(() => expect(app.paths).toContain("/v1/vaults/vault-1/bootstrap"));
  expect(manualFinished).toBe(false);
  app.bootstrap.resolve({
    status: 200, json: { vault: { id: "vault-1", name: "Test", activeKeyVersion: 1 }, wrappers: [] },
  });
  await manual;
  expect(app.paths.filter(path => path.endsWith("/bootstrap"))).toHaveLength(1);
  expect(app.paths).toContain("/v1/sync/token");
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
    expect(app.peer.sockets).toEqual([]);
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
  expect(app.paths).not.toContain("/v1/vaults/vault-1/bootstrap");
  expect(app.peer.sockets).toEqual([]);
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
  expect(app.peer.sockets).toEqual([]);
  expect(getNotices()).toEqual([]);
});
