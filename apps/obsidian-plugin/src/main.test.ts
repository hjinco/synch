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
import { t } from "./i18n";
import SynchPlugin from "./main";
import { SYNCH_SETTINGS_KEY } from "./settings/schema";
import {
  Notice,
  TFile,
  TFolder,
  createMockPlugin,
  findLatestButton,
  getCreatedElements,
  getNotices,
  getOpenModals,
  resetObsidianMocks,
  setRequestUrlMock,
} from "./test-stubs/obsidian";
import { DeletedFilesModal } from "./ui/settings/modals";
import { SyncLogsModal } from "./ui/settings/sync-logs-modal";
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

it("refreshes status indicators only for sync and storage events", () => {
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
  syncEnabled = true,
  connected = true,
  plugin = createPlugin(),
  cursor = 0,
  apiVersion = "2026.12.13",
  apiBaseUrl = "http://127.0.0.1:8787",
  deferToken = false,
} = {}) {
  vi.spyOn(plugin, "loadData").mockResolvedValue({
    [SYNCH_SETTINGS_KEY]: { syncEnabled, apiBaseUrl },
  });
  const layout = Promise.withResolvers<void>();
  const workspace = {
    onLayoutReady: (callback: () => void) => {
      void layout.promise.then(callback);
    },
    on: vi.fn(),
    getLeavesOfType: () => [],
    ensureSideLeaf: vi.fn(),
  };
  const vault = createTestPlugin().app.vault;
  Object.assign(plugin.app, { workspace, vault: Object.assign(vault, { on: vi.fn() }) });
  const statusBar = createEl("div");
  const addStatusBarItem = vi.fn(() => statusBar);
  const settingTabs: SynchSettingTab[] = [];
  const addSettingTab = (tab: SynchSettingTab) => {
    settingTabs.push(tab);
  };
  const commands = new Map<string, Command>();
  const addCommand = (command: Command) => {
    commands.set(command.id, command);
    return command;
  };
  let online: () => void = () => {
    throw new Error("Missing online listener");
  };
  const registerDomEvent = (target: unknown, name: string, listener: () => void) => {
    if (target === window && name === "online") online = listener;
  };
  Object.assign(plugin, {
    registerView: vi.fn(),
    registerDomEvent,
    addStatusBarItem,
    addSettingTab,
    addCommand,
  });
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
    json: {
      token: "test-token",
      expiresAt: Math.floor(Date.now() / 1000) + 120,
      vaultId: "vault-1",
      localVaultId,
    },
  };
  const tokenRequested = Promise.withResolvers<void>();
  const token = Promise.withResolvers<unknown>();
  const paths: string[] = [];
  setRequestUrlMock(async (input) => {
    const path = new URL((input as { url: string }).url).pathname;
    paths.push(path);
    switch (path) {
      case "/v1/auth/get-session":
        return auth.promise;
      case "/v1/sync/token":
        tokenRequested.resolve();
        return deferToken && paths.length === 1 ? token.promise : issued;
      default:
        throw new Error(`Unexpected startup request: ${path}`);
    }
  });

  await plugin.onload();
  const syncNow = commands.get("sync-now")?.callback;
  if (!syncNow) throw new Error("Missing sync command");
  expect(addStatusBarItem).toHaveBeenCalledOnce();
  expect(commands.has("disconnect-vault")).toBe(false);
  expect(settingTabs[0]?.getSettingDefinitions()).toEqual([
    { name: t("authentication"), desc: t("loading") },
  ]);
  expect(paths).toEqual([syncEnabled && connected ? "/v1/sync/token" : "/v1/auth/get-session"]);
  return {
    plugin,
    settings: settingTabs[0]!,
    statusBar,
    commands,
    layout,
    auth,
    token,
    issued,
    paths,
    peer,
    syncNow,
    online,
    noticeHidden: noticeHidden.promise,
    tokenRequested: tokenRequested.promise,
  };
}

const verified = { status: 200, json: { user: { id: "user", email: "test@example.com" } } };

const startupNotice = { message: t("sync.state.syncing"), timeout: 0 };

it("shows the startup notice before layout and hides it when the first sync finishes", async () => {
  const app = await loadPlugin();
  try {
    expect(getNotices()).toEqual([startupNotice]);
    expect(getCreatedElements().filter((el) => el.classes.includes("synch-sync-spinner"))).toEqual([
      expect.objectContaining({
        attributes: { "aria-hidden": "true", "data-icon": "loader-circle" },
      }),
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

it.each(["during layout", "after startup"])(
  "retries a network failure once when online %s",
  async (timing) => {
    const app = await loadPlugin({ deferToken: true });
    try {
      app.auth.resolve(verified);
      app.token.reject(new Error("Failed to fetch"));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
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
  },
);

it("waits for a pending token after layout, then loads identity only for the account command", async () => {
  const app = await loadPlugin({ deferToken: true });
  try {
    await app.tokenRequested;
    app.layout.resolve();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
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
    expect(app.statusBar.querySelector("button")?.getAttribute("aria-label")).toContain(
      t("sync.downloading"),
    );
    expect(getNotices()).toEqual([startupNotice]);

    app.peer.sockets[0]!.emit("close", { code: 1006, reason: "network lost" });
    await app.noticeHidden;
    expect(getNotices()).toEqual([]);
  } finally {
    app.plugin.onunload();
  }
});

it.each([{ syncEnabled: false }, { connected: false }])(
  "skips the startup notice with %o",
  async (options) => {
    const app = await loadPlugin(options);
    try {
      expect(getNotices()).toEqual([]);
    } finally {
      app.plugin.onunload();
    }
  },
);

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
  const previous = new ObsidianSyncDiagnostics(plugin);
  await previous.initialize();
  const closing = previous.close(history.promise);
  const app = await loadPlugin({ plugin });
  history.resolve();
  await closing;
  try {
    let manualFinished = false;
    const manual = Promise.resolve(app.syncNow()).then(() => {
      manualFinished = true;
    });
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
      type: "hello",
      lastKnownCursor: 0,
      requestId: expect.any(String),
      clientType: "obsidian-plugin",
      clientVersion: app.plugin.manifest.version,
    });
    app.peer.sockets[0]!.emit("close", { code: 4406, reason: "update_required" });
    await app.noticeHidden;
    expect(getNotices()).toEqual([{ message: t("plugin.latestAvailable"), timeout: 0 }]);
    expect(app.paths.some((path) => path.endsWith("/version-check"))).toBe(false);
    expect(app.peer.sockets).toHaveLength(1);
  } finally {
    app.plugin.onunload();
  }
});

it.each([undefined, "2026.12.12"])(
  "syncs without a server minimum for hello_ack API version %s",
  async (apiVersion) => {
    const app = await loadPlugin();
    try {
      app.layout.resolve();
      await app.peer.helloSent;
      expect(app.peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" });
      const socket = app.peer.sockets[0]!;
      socket.emitMessage({
        type: "hello_ack",
        requestId: socket.sentMessageAt(0).requestId,
        apiVersion,
        cursor: 1,
        policy: { storageLimitBytes: 1000000 },
        storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000000 },
      });
      await app.peer.pageRequested;
      expect(app.statusBar.querySelector("button")?.getAttribute("aria-label")).toContain(
        t("sync.downloading"),
      );
      expect(socket.closed).toBe(false);
    } finally {
      app.peer.page.resolve();
      app.plugin.onunload();
    }
  },
);

it("asks for the latest server version without exposing the minimum sent by the server", async () => {
  const app = await loadPlugin();
  try {
    app.layout.resolve();
    await app.peer.helloSent;
    expect(app.peer.sockets[0]?.sentMessageAt(0)).toMatchObject({ type: "hello" });
    const socket = app.peer.sockets[0]!;
    socket.emitMessage({
      type: "session_error",
      code: "server_update_required",
      message: "Update server to 2026.12.13",
    });
    await app.noticeHidden;
    expect(getNotices()).toEqual([
      {
        message: t("plugin.serverUpdateRequired"),
        timeout: 0,
      },
    ]);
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
    app.peer.sockets[0]!.emitMessage({
      type: "session_error",
      code: "server_update_required",
      message: "Update server",
    });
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
  async (apiBaseUrl) => {
    vi.spyOn(SyncController.prototype, "detachLocalVaultFromServer").mockRejectedValue(
      new Error("Offline"),
    );
    const app = await loadPlugin({ apiBaseUrl });
    try {
      await confirmDeployment(apiBaseUrl, "v3");
      app.layout.resolve();
      await app.peer.helloSent;
      app.peer.sockets[0]!.emitMessage({
        type: "session_error",
        code: "server_update_required",
        message: "Update server",
      });
      await app.noticeHidden;
      expect(app.settings.getSettingDefinitions()).toContainEqual(
        expect.objectContaining({ name: t("sync.paused") }),
      );
      const disconnect = app.commands.get("disconnect-vault")!.callback!;
      const pendingDisconnect = disconnect();
      await findLatestButton(t("vault.disconnect"))?.click();
      await pendingDisconnect;
      expect(app.settings.getSettingDefinitions()).toContainEqual(
        expect.objectContaining({
          name: t("sync.label"),
          aliases: [t("vault.create"), t("vault.connect")],
        }),
      );
      expect(getNotices().some((notice) => notice.timeout === 0)).toBe(false);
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

it("registers workspace file-menu actions to toggle folder and file exclusions with notices", async () => {
  const plugin = createPlugin();
  let fileMenuHandler:
    | ((menu: { addItem: (cb: (item: unknown) => void) => void }, file: unknown) => void)
    | null = null;
  Object.assign(plugin.app, {
    workspace: {
      on: (name: string, cb: (...args: unknown[]) => void) => {
        if (name === "file-menu") {
          fileMenuHandler = cb as typeof fileMenuHandler;
        }
        return {};
      },
    },
    vault: { configDir: ".obsidian" },
  });

  const fileRules = {
    includeImages: true,
    includeAudio: false,
    includeVideos: false,
    includePdf: true,
    includeOtherFiles: false,
    excludedFolders: [] as string[],
    excludedPatterns: [] as string[],
    includedHiddenFolders: [] as string[],
  };
  const updateExcludedFolders = vi.fn(async (paths: string[]) => {
    fileRules.excludedFolders = paths;
  });
  const updateExcludedPatterns = vi.fn(async (patterns: string[]) => {
    fileRules.excludedPatterns = patterns;
  });

  plugin["registerFileMenu"]({
    getSyncFileRules: () => fileRules,
    updateExcludedFolders,
    updateExcludedPatterns,
  } as never);

  expect(fileMenuHandler).not.toBeNull();

  const triggerMenu = async (target: unknown) => {
    const items: Array<{ title: string; onClick?: () => Promise<void> | void }> = [];
    fileMenuHandler!(
      {
        addItem: (cb) => {
          const item = {
            title: "",
            onClick: undefined as (() => Promise<void> | void) | undefined,
            setTitle(title: string) {
              this.title = title;
              return this;
            },
            setIcon() {
              return this;
            },
            onClickFn(fn: () => Promise<void> | void) {
              this.onClick = fn;
              return this;
            },
          };
          cb({
            setTitle: (title: string) => {
              item.title = title;
              return {
                setIcon: () => ({
                  onClick: (fn: () => Promise<void> | void) => {
                    item.onClick = fn;
                  },
                }),
              };
            },
          });
          items.push(item);
        },
      },
      target,
    );
    return items;
  };

  // Folder toggle: exclude -> include
  const folder = new TFolder("Archive");
  const folderItems = await triggerMenu(folder);
  expect(folderItems.map((i) => i.title)).toEqual([t("fileMenu.exclude")]);
  await folderItems[0]!.onClick?.();
  expect(updateExcludedFolders).toHaveBeenCalledWith(["Archive"]);
  expect(getNotices().at(-1)?.message).toBe(t("fileMenu.excludedNotice", { path: "Archive" }));

  // Nested folder covered by excluded parent gets no misleading menu item
  const nestedFolder = new TFolder("Archive/2025");
  expect(await triggerMenu(nestedFolder)).toEqual([]);

  // Reserved folder gets no menu item
  const reservedFolder = new TFolder(".git");
  expect(await triggerMenu(reservedFolder)).toEqual([]);

  // Re-trigger on excluded folder offers Include
  const includeFolderItems = await triggerMenu(folder);
  expect(includeFolderItems.map((i) => i.title)).toEqual([t("fileMenu.include")]);
  await includeFolderItems[0]!.onClick?.();
  expect(updateExcludedFolders).toHaveBeenLastCalledWith([]);
  expect(getNotices().at(-1)?.message).toBe(t("fileMenu.includedNotice", { path: "Archive" }));

  // File toggle: exclude exact path -> include
  const file = new TFile("notes/scratch.md");
  const fileItems = await triggerMenu(file);
  expect(fileItems.map((i) => i.title)).toEqual([t("fileMenu.exclude")]);
  await fileItems[0]!.onClick?.();
  expect(updateExcludedPatterns).toHaveBeenCalledWith(["notes/scratch.md"]);
  expect(getNotices().at(-1)?.message).toBe(
    t("fileMenu.excludedNotice", { path: "notes/scratch.md" }),
  );

  const includeFileItems = await triggerMenu(file);
  expect(includeFileItems.map((i) => i.title)).toEqual([t("fileMenu.include")]);
  await includeFileItems[0]!.onClick?.();
  expect(updateExcludedPatterns).toHaveBeenLastCalledWith([]);

  // A root file pattern must not exclude same-named nested files.
  const rootFileItems = await triggerMenu(new TFile("scratch.md"));
  await rootFileItems[0]!.onClick?.();
  expect(updateExcludedPatterns).toHaveBeenLastCalledWith(["/scratch.md"]);
  expect((await triggerMenu(new TFile("notes/scratch.md")))[0]?.title).toBe(t("fileMenu.exclude"));

  // Broader rules cannot be undone by this specific-file action.
  fileRules.excludedPatterns = ["*.md"];
  expect(await triggerMenu(file)).toEqual([]);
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
