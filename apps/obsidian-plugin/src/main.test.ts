/** @jest-environment jsdom */
import { createPeer } from "../test/sync-peer";
import type { Command } from "obsidian";
import { afterEach, expect, it, vi } from "bun:test";
import { ObsidianSyncDiagnostics } from "./adapters/sync-diagnostics";
import { ObsidianAuthSessionTokenStore } from "./adapters/auth-session-storage";
import { writeStoredRemoteVaultKeySecret } from "./adapters/remote-vault-device-storage";
import { confirmDeployment, readDeployment } from "./adapters/deployment-store";
import { SyncController } from "./app/sync-controller";
import { createDexieSyncStore } from "./adapters/dexie-store";
import { storedConnection } from "./app/__tests__/readiness-helpers";
import { createTestPlugin } from "./test-support/test-plugin";
import { getSynchLocale, setSynchLanguagePreference, t, type SynchLanguagePreference } from "./i18n";
import SynchPlugin from "./main";
import { SYNCH_SETTINGS_KEY } from "./settings/schema";
import {
  Notice, Platform, TFile, TFolder, createMockPlugin, findLatestButton, getCreatedElements, getNotices, getOpenModals, resetObsidianMocks, setLanguage, setRequestUrlMock,
} from "./test-stubs/obsidian";
import { DeletedFilesModal } from "./ui/settings/modals";
import { SyncLogsModal } from "./ui/settings/sync-logs-modal";
import type { SynchSettingTab } from "./ui/settings/settings-tab";

const defaultMobile = Platform.isMobile;

afterEach(() => {
  Platform.isMobile = defaultMobile;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetObsidianMocks();
  setSynchLanguagePreference("auto");
});

function createPlugin() {
  const host = createMockPlugin();
  return new SynchPlugin(host.app, host.manifest);
}

it("refreshes status indicators only for sync, storage, and conflict count events", () => {
  const plugin = createPlugin();
  const handleUiEvent = vi.fn();
  const queueRefresh = vi.fn();
  const syncSession = vi.fn();
  const desktop = vi.fn();
  const mobile = vi.fn();
  Object.assign(plugin, {
    settingsTab: { handleUiEvent },
    blockedFileDecorator: { queueRefresh },
    openFilePresence: { syncSession },
    statusBar: { refresh: desktop },
    mobileStatusIndicator: { refresh: mobile },
  });

  plugin["handleUiEvent"]({ type: "blocked-file-changed" });
  expect(handleUiEvent).toHaveBeenCalledWith({ type: "blocked-file-changed" });
  expect(queueRefresh).toHaveBeenCalledOnce();
  expect(desktop).not.toHaveBeenCalled();
  expect(mobile).not.toHaveBeenCalled();

  plugin["handleUiEvent"]({ type: "storage-status-changed" });
  expect(syncSession).not.toHaveBeenCalled();
  plugin["handleUiEvent"]({ type: "sync-status-changed" });
  expect(syncSession).toHaveBeenCalledOnce();
  expect(desktop).toHaveBeenCalledTimes(2);
  expect(mobile).toHaveBeenCalledTimes(2);
  expect(handleUiEvent).toHaveBeenCalledTimes(3);

  plugin["handleUiEvent"]({ type: "conflict-count-changed" });
  expect(desktop).toHaveBeenCalledTimes(3);
  expect(mobile).toHaveBeenCalledTimes(3);
  expect(handleUiEvent).toHaveBeenLastCalledWith({ type: "conflict-count-changed" });
});

it("wires file-open, active-leaf-change, and layout-change to version history refresh handlers", () => {
  const plugin = createPlugin();
  const listeners = new Map<string, () => void>();
  Object.assign(plugin.app, {
    workspace: {
      on: vi.fn((event: string, callback: () => void) => {
        listeners.set(event, callback);
        return { event };
      }),
    },
  });
  Object.assign(plugin, {
    registerDomEvent: vi.fn(),
    registerEvent: vi.fn(),
  });
  vi.stubGlobal("activeDocument", { visibilityState: "visible" });
  const controller = {
    queueAutoSyncResume: vi.fn(),
    refreshVersionHistoryViews: vi.fn(),
    refreshVisibleVersionHistoryViews: vi.fn(),
  };

  plugin["registerConnectivityEvents"](controller as never);

  expect(listeners.has("file-open")).toBe(true);
  expect(listeners.has("active-leaf-change")).toBe(true);
  expect(listeners.has("layout-change")).toBe(true);

  listeners.get("file-open")?.();
  expect(controller.refreshVersionHistoryViews).toHaveBeenCalledTimes(1);
  expect(controller.refreshVisibleVersionHistoryViews).toHaveBeenCalledTimes(0);

  listeners.get("active-leaf-change")?.();
  listeners.get("layout-change")?.();
  expect(controller.refreshVisibleVersionHistoryViews).toHaveBeenCalledTimes(2);
});

async function loadPlugin({
  syncEnabled = true, connected = true, plugin = createPlugin(), cursor = 0,
  apiVersion = "2026.12.13", apiBaseUrl = "http://127.0.0.1:8787", deferToken = false,
  language,
}: {
  syncEnabled?: boolean;
  connected?: boolean;
  plugin?: SynchPlugin;
  cursor?: number;
  apiVersion?: string;
  apiBaseUrl?: string;
  deferToken?: boolean;
  language?: SynchLanguagePreference;
} = {}) {
  vi.spyOn(plugin, "loadData").mockResolvedValue({
    [SYNCH_SETTINGS_KEY]: { syncEnabled, apiBaseUrl, ...(language ? { language } : {}) },
  });
  const layout = Promise.withResolvers<void>();
  const workspace = {
    onLayoutReady: (callback: () => void) => { void layout.promise.then(callback); },
    on: vi.fn(),
    getLeavesOfType: () => [],
    iterateAllLeaves: vi.fn(),
    ensureSideLeaf: vi.fn(),
  };
  const vault = createTestPlugin().app.vault;
  Object.assign(plugin.app, { workspace, vault: Object.assign(vault, { on: vi.fn() }) });
  const statusBar = createEl("div");
  const addStatusBarItem = vi.fn(() => statusBar);
  const settingTabs: SynchSettingTab[] = [];
  const addSettingTab = (tab: SynchSettingTab) => { settingTabs.push(tab); };
  const commands = new Map<string, Command>();
  const addCommand = (command: Command) => {
    commands.set(command.id, command);
    return command;
  };
  let online: () => void = () => { throw new Error("Missing online listener"); };
  const registerDomEvent = (target: unknown, name: string, listener: () => void) => {
    if (target === window && name === "online") online = listener;
  };
  Object.assign(plugin, { registerView: vi.fn(), registerDomEvent, addStatusBarItem, addSettingTab, addCommand });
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

  const peer = createPeer(cursor, apiVersion);
  const auth = Promise.withResolvers<unknown>();
  const noticeHidden = Promise.withResolvers<void>();
  const hide = Notice.prototype.hide;
  vi.spyOn(Notice.prototype, "hide").mockImplementation(function (this: Notice) {
    hide.call(this);
    noticeHidden.resolve();
  });
  const issued = {
    status: 200,
    json: { token: "test-token", expiresAt: Math.floor(Date.now() / 1000) + 120, vaultId: "vault-1", localVaultId },
  };
  const tokenRequested = Promise.withResolvers<void>();
  const token = Promise.withResolvers<unknown>();
  const paths: string[] = [];
  setRequestUrlMock(async (input) => {
    const path = new URL((input as { url: string }).url).pathname;
    paths.push(path);
    switch (path) {
      case "/v1/auth/get-session": return auth.promise;
      case "/v1/sync/token":
        tokenRequested.resolve();
        return deferToken && paths.length === 1 ? token.promise : issued;
      default: throw new Error(`Unexpected startup request: ${path}`);
    }
  });

  await plugin.onload();
  const syncNow = commands.get("sync-now")?.callback;
  if (!syncNow) throw new Error("Missing sync command");
  expect(addStatusBarItem).toHaveBeenCalledTimes(Platform.isMobile ? 0 : 1);
  expect(commands.has("show-sync-status")).toBe(Platform.isMobile);
  expect(commands.has("disconnect-vault")).toBe(false);
  expect(settingTabs[0]?.getSettingDefinitions()).toEqual([
    { name: t("authentication"), desc: t("loading") },
  ]);
  expect(paths).toEqual([syncEnabled && connected ? "/v1/sync/token" : "/v1/auth/get-session"]);
  return {
    plugin, settings: settingTabs[0]!, statusBar, commands, layout, auth, token, issued, paths, peer, syncNow, online,
    noticeHidden: noticeHidden.promise, tokenRequested: tokenRequested.promise,
  };
}

const verified = { status: 200, json: { user: { id: "user", email: "test@example.com" } } };

const startupNotice = { message: t("sync.state.syncing"), timeout: 0 };

it.each(["desktop", "mobile"])("shows the startup notice until the first sync finishes on %s", async platform => {
  Platform.isMobile = platform === "mobile";
  const app = await loadPlugin();
  try {
    expect(getNotices()).toEqual([startupNotice]);
    expect(getCreatedElements().filter(el => el.classes.includes("synch-sync-spinner"))).toEqual([
      expect.objectContaining({ attributes: { "aria-hidden": "true", "data-icon": "loader-circle" } }),
    ]);
    app.layout.resolve();
    await app.peer.helloSent;
    expect(app.paths).toEqual(["/v1/sync/token"]);
    expect(app.peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" });
    expect(getNotices()).toEqual([startupNotice]);
    app.peer.hello.resolve();
    app.peer.page.resolve();
    await app.noticeHidden;
    expect(getNotices()).toEqual([]);
  } finally {
    app.peer.hello.resolve();
    app.peer.page.resolve();
    app.plugin.onunload();
  }
});

it.each(["during layout", "after startup"])("retries a network failure once when online %s", async timing => {
  const app = await loadPlugin({ deferToken: true });
  try {
    app.auth.resolve(verified);
    app.token.reject(new Error("Failed to fetch"));
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    if (timing === "during layout") app.online();
    expect(app.paths).toEqual(["/v1/sync/token"]);
    app.layout.resolve();
    if (timing === "after startup") {
      await app.noticeHidden;
      expect(app.paths).toEqual(["/v1/sync/token"]);
      expect(app.peer.sockets).toHaveLength(0);
      app.online();
    }
    await app.peer.helloSent;
    expect(app.paths).toEqual(["/v1/sync/token", "/v1/auth/get-session", "/v1/sync/token"]);
    expect(app.peer.sockets).toHaveLength(1);
  } finally {
    app.peer.hello.resolve();
    app.peer.page.resolve();
    app.plugin.onunload();
  }
});

it("waits for a pending token after layout, then loads identity only for the account command", async () => {
  const app = await loadPlugin({ deferToken: true });
  try {
    await app.tokenRequested;
    app.layout.resolve();
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(app.peer.sockets).toHaveLength(0);
    expect(app.commands.has("disconnect-vault")).toBe(false);
    app.token.resolve(app.issued);
    await app.peer.helloSent;
    expect(app.paths).toEqual(["/v1/sync/token"]);
    app.auth.resolve(verified);
    const show = app.commands.get("show-auth-status")!.callback!;
    await show();
    await show();
    expect(getNotices().at(-1)?.message).toBe(t("auth.signedIn", { name: "test@example.com" }));
    expect(app.paths).toEqual(["/v1/sync/token", "/v1/auth/get-session"]);
  } finally {
    app.peer.hello.resolve();
    app.peer.page.resolve();
    app.plugin.onunload();
  }
});

it("discards an identity lookup completed after the plugin stops", async () => {
  const app = await loadPlugin();
  app.layout.resolve();
  app.peer.hello.resolve();
  app.peer.page.resolve();
  await app.noticeHidden;
  const show = app.commands.get("show-auth-status")!.callback!();
  expect(app.paths).toEqual(["/v1/sync/token", "/v1/auth/get-session"]);
  app.plugin.onunload();
  app.auth.resolve(verified);
  await show;
  expect(getNotices()).toEqual([]);
});

it("keeps the notice during realtime transfer after startup and hides it when sync goes offline", async () => {
  const app = await loadPlugin({ cursor: 1 });
  app.peer.hello.resolve();
  try {
    app.layout.resolve();
    await app.peer.pageRequested;
    expect(app.statusBar.querySelector("button")?.getAttribute("aria-label")).toContain(t("sync.downloading"));
    expect(getNotices()).toEqual([startupNotice]);

    app.peer.sockets[0]!.emit("close", { code: 1006, reason: "network lost" });
    await app.noticeHidden;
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

it("stops the application but keeps diagnostics accessible when the first store read fails", async () => {
  setLanguage("ko-KR");
  const plugin = createPlugin();
  plugin.app.saveLocalStorage("synch.recordSync", true);
  const cleanup: (() => void)[] = [];
  const commands: Command[] = [];
  const tabs: SynchSettingTab[] = [];
  Object.assign(plugin.app, {
    workspace: { onLayoutReady: vi.fn() },
    vault: Object.assign(createTestPlugin().app.vault, { on: vi.fn() }),
  });
  Object.assign(plugin, {
    registerView: vi.fn(), register: (callback: () => void) => cleanup.push(callback),
    addCommand: (command: Command) => commands.push(command),
    addSettingTab: (tab: SynchSettingTab) => tabs.push(tab),
  });
  vi.spyOn(SyncController.prototype, "readStoredConnection").mockRejectedValue(new Error("PRIVATE"));
  const stop = vi.spyOn(SyncController.prototype, "stop");
  const startup = vi.spyOn(SyncController.prototype, "ensureAutoSyncState");
  const load = vi.spyOn(ObsidianSyncDiagnostics.prototype, "loadHistory");
  await plugin.onload();
  expect(stop).toHaveBeenCalledOnce();
  expect(startup).not.toHaveBeenCalled();
  expect(commands.map(command => command.id)).toEqual(["open-sync-logs"]);
  expect(tabs[0]?.getSettingDefinitions()[0]).toMatchObject({ desc: t("sync.runtimeUnavailable") });
  commands[0]?.callback?.();
  const modal = getOpenModals()[0]!;
  await load.mock.results[0].value;
  await new Promise(resolve => setTimeout(resolve, 80));
  expect(getCreatedElements().map(element => element.text)).toContain("store unexpected");
  expect(JSON.stringify(getCreatedElements())).not.toContain("PRIVATE");
  modal.close();
  plugin.onunload();
  for (const callback of cleanup) callback();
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

it("loads the UI during authentication and shares vault restoration with a queued manual sync", async () => {
  const history = Promise.withResolvers<void>();
  const plugin = createPlugin();
  plugin.app.saveLocalStorage("synch.recordSync", true);
  const previous = new ObsidianSyncDiagnostics(plugin);
  previous.initialize();
  const closing = previous.close(history.promise);
  const app = await loadPlugin({ plugin });
  history.resolve();
  await closing;
  try {
    let manualFinished = false;
    const manual = Promise.resolve(app.syncNow()).then(() => { manualFinished = true; });
    // The vault index is still loading. Neither sync can start yet.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(app.paths).toEqual(["/v1/sync/token"]);
    expect(app.peer.sockets).toHaveLength(0);
    app.layout.resolve();
    await app.peer.helloSent;
    expect(manualFinished).toBe(false);
    app.peer.hello.resolve();
    app.peer.page.resolve();
    await manual;
    app.settings.getSettingDefinitions();
    expect(app.paths).toEqual(["/v1/sync/token"]);
    expect(app.commands.has("disconnect-vault")).toBe(true);
  } finally {
    app.plugin.onunload();
  }
});

it("sends the plugin version in hello and surfaces 4406 without an HTTP version check", async () => {
  const app = await loadPlugin();
  try {
    app.layout.resolve();
    await app.peer.helloSent;
    expect(app.peer.sockets[0]?.sentMessageAt(0)).toEqual({
      type: "hello", lastKnownCursor: 0, requestId: expect.any(String),
      clientType: "obsidian-plugin", clientVersion: app.plugin.manifest.version,
    });
    app.peer.sockets[0]!.emit("close", { code: 4406, reason: "update_required" });
    await app.noticeHidden;
    expect(getNotices()).toEqual([{ message: t("plugin.latestAvailable"), timeout: 0 }]);
    expect(app.paths.some(path => path.endsWith("/version-check"))).toBe(false);
    expect(app.peer.sockets).toHaveLength(1);
  } finally {
    app.plugin.onunload();
  }
});

it.each([undefined, "2026.12.12"])("syncs without a server minimum for hello_ack API version %s", async apiVersion => {
  const app = await loadPlugin();
  try {
    app.layout.resolve();
    await app.peer.helloSent;
    expect(app.peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" });
    const socket = app.peer.sockets[0]!;
    socket.emitMessage({
      type: "hello_ack", requestId: socket.sentMessageAt(0).requestId, apiVersion, cursor: 1,
      policy: { storageLimitBytes: 1000000 },
      storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000000 },
    });
    await app.peer.pageRequested;
    expect(app.statusBar.querySelector("button")?.getAttribute("aria-label")).toContain(t("sync.downloading"));
    expect(socket.closed).toBe(false);
  } finally {
    app.peer.page.resolve();
    app.plugin.onunload();
  }
});

it("asks for the latest server version without exposing the minimum sent by the server", async () => {
  const app = await loadPlugin();
  try {
    app.layout.resolve();
    await app.peer.helloSent;
    expect(app.peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" });
    const socket = app.peer.sockets[0]!;
    socket.emitMessage({ type: "session_error", code: "server_update_required", message: "Update server to 2026.12.13" });
    await app.noticeHidden;
    expect(getNotices()).toEqual([{
      message: t("plugin.serverUpdateRequired"), timeout: 0,
    }]);
    expect(socket.sent).toHaveLength(1);
    expect(socket.closed).toBe(true);
  } finally {
    app.plugin.onunload();
  }
});

it.each([
  ["https://api.synch.run", t("sync.unavailable")],
  ["http://127.0.0.1:8787", t("plugin.serverUpdateRequired")],
])("shows the right notice for %s and clears it on retry", async (apiBaseUrl, message) => {
  const app = await loadPlugin({ apiBaseUrl, apiVersion: "2026.12.15" });
  try {
    app.layout.resolve();
    await app.peer.helloSent;
    app.peer.sockets[0]!.emitMessage({ type: "session_error", code: "server_update_required", message: "Update server" });
    await app.noticeHidden;
    expect(getNotices()).toEqual([{ message, timeout: 0 }]);
    app.peer.hello.resolve();
    app.peer.page.resolve();
    await app.syncNow();
    expect(app.peer.sockets).toHaveLength(2);
    expect(app.peer.sockets[1]!.sentMessageAt(0)).toMatchObject({ type: "hello" });
    expect(getNotices()).toEqual([]);
  } finally {
    app.plugin.onunload();
  }
});

it.each(["https://api.synch.run", "https://self-hosted.example.org"])(
  "offers vault creation and connection after disconnecting a blocked vault on %s",
  async apiBaseUrl => {
    vi.spyOn(SyncController.prototype, "detachLocalVaultFromServer").mockRejectedValue(new Error("Offline"));
    const app = await loadPlugin({ apiBaseUrl });
    try {
      await confirmDeployment(apiBaseUrl, "v3");
      app.layout.resolve();
      await app.peer.helloSent;
      app.peer.sockets[0]!.emitMessage({ type: "session_error", code: "server_update_required", message: "Update server" });
      await app.noticeHidden;
      expect(app.settings.getSettingDefinitions()).toContainEqual(expect.objectContaining({ name: t("sync.paused") }));
      const disconnect = app.commands.get("disconnect-vault")!.callback!;
      const pendingDisconnect = disconnect();
      await findLatestButton(t("vault.disconnect"))?.click();
      await pendingDisconnect;
      expect(app.settings.getSettingDefinitions()).toContainEqual(expect.objectContaining({
        name: t("sync.label"), aliases: [t("vault.create"), t("vault.connect")],
      }));
      expect(getNotices().some(notice => notice.timeout === 0)).toBe(false);
      expect(await readDeployment(apiBaseUrl)).toBe("v3");
    } finally {
      app.plugin.onunload();
    }
  },
);

it("ignores a sync token denial received after unload", async () => {
  const app = await loadPlugin({ deferToken: true });
  app.layout.resolve();
  const manual = app.syncNow();
  await app.tokenRequested;
  app.plugin.onunload();
  app.token.resolve({ status: 403, json: { error: "forbidden" } });
  await manual;
  expect(app.peer.sockets).toEqual([]);
  expect(getNotices()).toEqual([]);
});

it("opens SyncLogsModal and DeletedFilesModal from Command Palette commands", async () => {
  const app = await loadPlugin({ syncEnabled: false });
  try {
    app.commands.get("open-sync-logs")?.callback?.();
    app.commands.get("open-deleted-files")?.callback?.();

    const modals = getOpenModals();
    expect(modals.some((modal) => modal instanceof SyncLogsModal)).toBe(true);
    expect(modals.some((modal) => modal instanceof DeletedFilesModal)).toBe(true);
  } finally {
    app.plugin.onunload();
  }
});

async function loadFileMenu() {
  const { plugin } = await loadPlugin({ syncEnabled: false, connected: false });
  const controller = plugin["controller"]!;
  type Action = { title: string; click: () => Promise<void> };
  let handler!: (menu: unknown, file: TFile | TFolder) => void;
  Object.assign(plugin.app.workspace, {
    on: (name: string, callback: typeof handler) => {
      expect(name).toBe("file-menu");
      handler = callback;
      return {};
    },
  });
  plugin["registerFileMenu"](controller);
  function menu(file: TFile | TFolder) {
    const actions: Action[] = [];
    handler({
      addItem(build: (item: unknown) => void) {
        build({
          setTitle: (title: string) => ({
            setIcon: () => ({
              onClick: (click: Action["click"]) => actions.push({ title, click }),
            }),
          }),
        });
      },
    }, file);
    return actions;
  }
  return { plugin, controller, menu };
}

it("offers only effective exclusions and keeps root file rules anchored", async () => {
  const { plugin, controller, menu } = await loadFileMenu();
  try {
    const folder = new TFolder("Archive");
    expect(menu(folder)[0]?.title).toBe(t("fileMenu.exclude"));
    await menu(folder)[0]!.click();
    expect(controller.getSyncFileRules().excludedFolders).toEqual(["Archive"]);
    expect(getNotices().at(-1)?.message).toBe(t("fileMenu.excludedNotice", { path: "Archive" }));
    expect(menu(new TFolder("Archive/2025"))).toEqual([]);
    expect(menu(new TFolder(".git"))).toEqual([]);
    expect(menu(folder)[0]?.title).toBe(t("fileMenu.include"));
    await menu(folder)[0]!.click();
    expect(controller.getSyncFileRules().excludedFolders).toEqual([]);
    expect(getNotices().at(-1)?.message).toBe(t("fileMenu.includedNotice", { path: "Archive" }));

    const file = new TFile("notes/scratch.md");
    expect(menu(file)[0]?.title).toBe(t("fileMenu.exclude"));
    await menu(file)[0]!.click();
    expect(controller.getSyncFileRules().excludedPatterns).toEqual(["notes/scratch.md"]);
    expect(menu(file)[0]?.title).toBe(t("fileMenu.include"));
    await menu(file)[0]!.click();
    expect(controller.getSyncFileRules().excludedPatterns).toEqual([]);
    await menu(new TFile("scratch.md"))[0]!.click();
    expect(controller.getSyncFileRules().excludedPatterns).toEqual(["/scratch.md"]);
    expect(menu(file)[0]?.title).toBe(t("fileMenu.exclude"));
    await controller.updateExclusions("excludedPatterns", ["/scratch.md"], ["*.md"]);
    expect(menu(file)).toEqual([]);
  } finally {
    plugin.onunload();
  }
});

it("keeps concurrent file and folder menu changes across saves", async () => {
  const { plugin, controller, menu } = await loadFileMenu();
  try {
    const targets = [new TFile("a.md"), new TFile("b.md"), new TFolder("A"), new TFolder("B")];
    await Promise.all(targets.map(target => menu(target)[0]!.click()));
    expect(controller.getSyncFileRules()).toMatchObject({
      excludedPatterns: ["/a.md", "/b.md"], excludedFolders: ["A", "B"],
    });
    await Promise.all(targets.map(target => menu(target)[0]!.click()));
    expect(controller.getSyncFileRules()).toMatchObject({ excludedPatterns: [], excludedFolders: [] });
  } finally {
    plugin.onunload();
  }
});

it("does not confirm a menu exclusion when the settings write fails", async () => {
  const { plugin, controller, menu } = await loadFileMenu();
  try {
    const save = vi.spyOn(plugin, "saveData").mockRejectedValueOnce(new Error("disk full"));
    const file = new TFile("private.md");
    await menu(file)[0]!.click();
    expect(save).toHaveBeenCalled();
    expect(controller.getSyncFileRules().excludedPatterns).toEqual([]);
    const success = t("fileMenu.excludedNotice", { path: file.path });
    expect(getNotices().map(n => n.message)).not.toContain(success);
    await menu(file)[0]!.click();
    expect(getNotices().at(-1)?.message).toBe(success);
  } finally {
    plugin.onunload();
  }
});

it("preserves menu changes while saving an older settings view", async () => {
  const { plugin, controller, menu } = await loadFileMenu();
  try {
    const key = "excludedPatterns";
    await controller.updateExclusions(key, [], ["/old.md"]);
    const initial = controller.getSyncFileRules()[key];
    await Promise.all([
      menu(new TFile("old.md"))[0]!.click(),
      menu(new TFile("private.md"))[0]!.click(),
      controller.updateExclusions(key, initial, [...initial, "*.tmp"]),
    ]);
    expect(controller.getSyncFileRules()[key]).toEqual(["*.tmp", "/private.md"]);
  } finally {
    plugin.onunload();
  }
});

it("reports an earlier failed exclusion even when the next one saves", async () => {
  const { plugin, controller, menu } = await loadFileMenu();
  try {
    vi.spyOn(plugin, "saveData").mockRejectedValueOnce(new Error("disk full"));
    await Promise.all(["a.md", "b.md"].map(path => menu(new TFile(path))[0]!.click()));
    expect(controller.getSyncFileRules().excludedPatterns).toEqual(["/b.md"]);
    const messages = getNotices().map(n => n.message);
    expect(messages).toContain(t("fileMenu.excludedNotice", { path: "b.md" }));
    expect(messages).not.toContain(t("fileMenu.excludedNotice", { path: "a.md" }));
    expect(messages.filter(message => typeof message === "string" && message.includes("disk full"))).toHaveLength(1);
  } finally {
    plugin.onunload();
  }
});

it("applies a saved plugin language on startup, updates it from settings, and resets on unload", async () => {
  setLanguage("en");
  const app = await loadPlugin({ syncEnabled: false, connected: false, language: "uk" });
  try {
    expect(getSynchLocale()).toBe("uk");
    expect(app.commands.get("sync-now")?.name).toBe("Синхронізувати зараз");
    expect(app.settings.getControlValue("language")).toBe("uk");

    const saveData = vi.spyOn(app.plugin, "saveData").mockResolvedValue(undefined);
    const refresh = vi.spyOn(app.settings, "refresh");
    await app.settings.setControlValue("language", "ru");

    expect(getSynchLocale()).toBe("ru");
    expect(app.settings.getControlValue("language")).toBe("ru");
    expect(app.commands.get("sync-now")?.name).toBe(t("sync.now"));
    expect(saveData).toHaveBeenCalledWith(expect.objectContaining({
      [SYNCH_SETTINGS_KEY]: expect.objectContaining({ language: "ru" }),
    }));
    expect(refresh).toHaveBeenCalled();
  } finally {
    app.plugin.onunload();
  }
  expect(getSynchLocale()).toBe("en");
});
