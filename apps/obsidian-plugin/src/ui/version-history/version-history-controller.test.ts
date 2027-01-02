import type { SyncHistory } from "@synch/sync-runtime";
import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { TFile, TFolder, type App, type Plugin, type WorkspaceLeaf } from "obsidian";
import { afterEach, describe, expect, it, vi } from "bun:test";

import { setSynchLanguagePreference, t } from "../../i18n";
import SynchPlugin from "../../main";
import {
  buttonTexts,
  createMockPlugin,
  findCreatedElement,
  findLatestButton,
  getCreatedElements,
  getCreatedElementTexts,
  getMarkdownRenderCalls,
  getNotices,
  getOpenModals,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import type { SynchEntryVersion, SynchVersionPreview } from "../contracts";
import { SynchVersionHistoryController } from "./version-history-controller";
import {
  SYNCH_VERSION_HISTORY_VIEW_TYPE, SynchVersionHistoryView, type VersionHistoryViewController,
} from "./version-history-view";
import { VersionPreviewModal } from "./version-preview-modal";

afterEach(() => {
  setSynchLanguagePreference("auto");
  vi.restoreAllMocks();
});

describe("SynchVersionHistoryController", () => {
  it("keeps deleted file details in the list and sends only the selected revisions for restore and purge", async () => {
    const files = [
      { entryId: "first", path: "a.md", revision: 7, deletedAt: 20 },
      { entryId: "second", path: "b.md", revision: 4, deletedAt: 10 },
    ];
    const nextBefore = { entryId: "second", deletedAt: 10 };
    const restoreDeletedEntries = vi.fn(async () => ({ restored: 1, failures: [] }));
    const purgeDeletedEntries = vi.fn(async () => ({ purged: 1, failures: [] }));
    const controller = createController(createWorkspaceMock(), {
      history: createHistoryMock({}, {
        list: async () => ({ entries: files, hasMore: true, nextBefore }),
        restore: restoreDeletedEntries,
        purge: purgeDeletedEntries,
      }),
    });

    const page = await controller.listDeletedFiles(null, 2);
    expect(page).toEqual({ files, hasMore: true, nextBefore });
    await controller.restoreDeletedFiles([page.files[0]]);
    await controller.purgeDeletedFiles([page.files[1]]);
    expect(restoreDeletedEntries).toHaveBeenCalledWith([{ entryId: "first", revision: 7 }]);
    expect(purgeDeletedEntries).toHaveBeenCalledWith([{ entryId: "second", revision: 4 }]);
  });

  it("creates a right-side history leaf once and reuses it on repeated calls", async () => {
    const workspace = createWorkspaceMock();
    const controller = createController(workspace);

    await controller.ensurePane();

    expect(workspace.ensureSideLeaf).toHaveBeenCalledWith(
      SYNCH_VERSION_HISTORY_VIEW_TYPE,
      "right",
      {
        active: false,
        reveal: false,
        split: false,
      },
    );
    expect(workspace.leaves).toHaveLength(1);

    await controller.ensurePane();

    expect(workspace.ensureSideLeaf).toHaveBeenCalledTimes(1);
    expect(workspace.leaves).toHaveLength(1);
  });

  it("keeps one existing history leaf and detaches duplicates", async () => {
    const workspace = createWorkspaceMock([
      createLeaf("first"),
      createLeaf("duplicate-a"),
      createLeaf("duplicate-b"),
    ]);
    const controller = createController(workspace);

    await controller.ensurePane();

    expect(workspace.ensureSideLeaf).not.toHaveBeenCalled();
    expect(workspace.leaves.map((leaf) => leaf.id)).toEqual(["first"]);
    expect(workspace.detachedLeafIds).toEqual(["duplicate-a", "duplicate-b"]);
  });

  it("opens the existing history leaf without creating a duplicate", async () => {
    const existingLeaf = createLeaf("existing");
    const workspace = createWorkspaceMock([existingLeaf]);
    const controller = createController(workspace);

    await controller.openPane();

    expect(workspace.ensureSideLeaf).not.toHaveBeenCalled();
    expect(workspace.revealLeaf).toHaveBeenCalledTimes(1);
    expect(workspace.revealLeaf).toHaveBeenCalledWith(existingLeaf);
    expect(workspace.leaves).toHaveLength(1);
  });

  it("loads a restored history pane when the store is ready and keeps older pages when startup finishes", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("restored");
    const workspace = createWorkspaceMock([leaf]);
    const file = Object.assign(new TFile(), { path: "note.md" });
    workspace.getActiveFile.mockReturnValue(file);
    const latestVersion = createEntryVersion();
    const olderVersion = { ...latestVersion, capturedAt: 0, versionId: "older" };
    const cursor = { capturedAt: latestVersion.capturedAt, versionId: latestVersion.versionId };
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
      async (path, { before }) => ({
        path,
        dirty: false,
        versions: [before ? olderVersion : latestVersion],
        hasMore: !before,
        nextBefore: before ? null : cursor,
      }),
    );
    const restoreVersion = vi.fn<SyncHistory["versions"]["restore"]>();
    const controller = createController(workspace, {
      history: createHistoryMock({
        list: listVersions,
        restore: restoreVersion,
      }),
    });
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;

    await view.onOpen();
    expect(getCreatedElementTexts()).toContain(t("version.loadingHistory"));
    expect(listVersions).not.toHaveBeenCalled();

    const refresh = vi.spyOn(view, "refresh");
    controller.updateStoreAvailability("ready");
    await refresh.mock.results[0].value;
    expect(getCreatedElementTexts()).toContain(t("loadMore"));
    findCreatedElement(el => el.tag === "button" && el.text === t("loadMore"))!.click();
    await vi.waitFor(() => expect(getCreatedElements().filter(el => el.text === t("preview"))).toHaveLength(2));
    setSynchLanguagePreference("uk");
    controller.refreshLanguage();
    const translated = getCreatedElements();
    expect(translated.filter(el => el.text === t("preview"))).toHaveLength(2);
    expect(translated.some(el => el.text === t("loadMore"))).toBe(false);
    controller.updateStoreAvailability("unavailable");
    controller.updateStoreAvailability("ready");

    expect(listVersions.mock.calls).toEqual([
      [file.path, { before: null, limit: 25 }],
      [file.path, { before: cursor, limit: 25 }],
    ]);
    await controller.restoreActiveFileVersion(olderVersion.versionId);
    expect(restoreVersion).toHaveBeenCalledWith(file.path, olderVersion);
  });

  it("reloads an open history pane after an offline startup when the store becomes available", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("restored");
    const workspace = createWorkspaceMock([leaf]);
    const file = Object.assign(new TFile(), { path: "offline.md" });
    workspace.getActiveFile.mockReturnValue(file);
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>()
      .mockResolvedValue(null);
    const controller = createController(workspace, {
      history: createHistoryMock({ list: listVersions }),
    });
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;
    await view.onOpen();

    const refresh = vi.spyOn(view, "refresh");
    controller.updateStoreAvailability("unavailable");
    await refresh.mock.results[0].value;
    expect(getCreatedElementTexts()).toContain("Connect and sign in before viewing version history.");
    expect(listVersions).not.toHaveBeenCalled();

    controller.updateStoreAvailability("ready");
    await refresh.mock.results[1].value;
    expect(getCreatedElementTexts()).toContain("This file has not synced yet.");
    expect(listVersions).toHaveBeenCalledExactlyOnceWith(file.path, { before: null, limit: 25 });
  });

  it.each(["delete", "upsert"] as const)("confirms the effect of a %s version before restoring", async op => {
    resetObsidianMocks();
    const deleted = op === "delete";
    const version: SynchEntryVersion = {
      versionId: "version-1", op, reason: "before_restore", capturedAt: 1,
    };
    const restoreActiveFileVersion = vi.fn<VersionHistoryViewController["restoreActiveFileVersion"]>(async () => {});
    const view = new SynchVersionHistoryView(createLeaf("history"), {
      listActiveFileVersions: async () => ({
        status: "ready", path: "note.md", dirty: false, versions: [version], hasMore: false, nextBefore: null,
      }),
      previewActiveFileVersion: vi.fn<VersionHistoryViewController["previewActiveFileVersion"]>(),
      restoreActiveFileVersion,
    });
    await view.onOpen();
    const action = t(deleted ? "version.deleteFile" : "version.restore");
    const capturedAt = new Date(version.capturedAt).toLocaleString();
    expect(getCreatedElementTexts()).toContain(t(deleted ? "version.deletedState" : "version.beforeRestore"));
    expect(getCreatedElementTexts()).toContain(action);

    const cancelled = view["restoreVersion"](version);
    const prompt = t(deleted ? "version.deleteConfirm" : "version.restoreConfirm", { capturedAt });
    expect(getCreatedElementTexts()).toContain(prompt);
    expect(buttonTexts()).toEqual([t("cancel"), action]);
    await findLatestButton(t("cancel"))!.click();
    await cancelled;
    expect(restoreActiveFileVersion).not.toHaveBeenCalled();

    const confirmed = view["restoreVersion"](version);
    await findLatestButton(action)!.click();
    await confirmed;
    expect(restoreActiveFileVersion).toHaveBeenCalledExactlyOnceWith(version.versionId);
    expect(getNotices()[0]?.message).toBe(t(deleted ? "version.fileDeleted" : "version.restored"));
  });

  it("requires an active file and a known version before preview or restore", async () => {
    const workspace = createWorkspaceMock();
    const controller = createController(workspace);
    await expect(controller.previewActiveFileVersion("missing")).rejects.toThrow("Open a synced file before previewing");
    await expect(controller.restoreActiveFileVersion("missing")).rejects.toThrow("Open a synced file before restoring");

    workspace.getActiveFile.mockReturnValue(Object.assign(new TFile(), { path: "note.md" }));
    await expect(controller.previewActiveFileVersion("missing")).rejects.toThrow("Refresh version history before previewing");
    await expect(controller.restoreActiveFileVersion("missing")).rejects.toThrow("Refresh version history before restoring");
  });

  it("includes current file text when previewing an active text version", async () => {
    const cachedRead = vi.fn(async () => "current body\n");
    const { activeFile, version, history, preview } = await previewTextVersion(cachedRead);

    expect(history.versions.preview).toHaveBeenCalledWith(
      activeFile.path,
      version,
    );
    expect(cachedRead).toHaveBeenCalledWith(activeFile);
    expect(preview).toMatchObject({
      status: "text",
      text: "old body\n",
      currentText: "current body\n",
    });
  });

  it("falls back to plain preview when current file text cannot be read", async () => {
    const { preview, activeFile } = await previewTextVersion(vi.fn().mockRejectedValue(new Error("read failed")));

    expect(preview).toEqual({
      status: "text",
      path: activeFile.path,
      reason: "auto",
      capturedAt: 1,
      text: "old body\n",
    });
  });

  it("populates encryptedSizeBytes only for non-manifest upserts with rootCipherBytes and formats row size", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("history");
    const workspace = createWorkspaceMock([leaf]);
    const file = Object.assign(new TFile(), { path: "note.md" });
    workspace.getActiveFile.mockReturnValue(file);

    const wholeVersion = {
      ...createEntryVersion(),
      versionId: "whole-1",
      contentRef: { rootId: "root-1", rootKind: "whole" as const },
      rootCipherBytes: 4200,
      reason: "auto" as const,
    };
    const manifestVersion = {
      ...createEntryVersion(),
      versionId: "manifest-1",
      contentRef: { rootId: "root-2", rootKind: "manifest" as const },
      rootCipherBytes: 1200,
      reason: "before_restore" as const,
    };
    const legacyVersion = {
      ...createEntryVersion(),
      versionId: "legacy-1",
      reason: "manual" as const,
    };
    const deletedVersion = {
      ...createEntryVersion(),
      versionId: "deleted-1",
      op: "delete" as const,
      blobId: null,
      rootCipherBytes: 900,
      reason: "before_delete" as const,
    };

    const controller = createController(workspace, {
      history: createHistoryMock({
        list: vi.fn(async () => ({
          path: file.path,
          dirty: false,
          versions: [wholeVersion, manifestVersion, legacyVersion, deletedVersion],
          hasMore: false,
          nextBefore: null,
        })),
      }),
    });
    controller.updateStoreAvailability("ready");

    const state = await controller.listActiveFileVersions(null, 25);
    expect(state.status).toBe("ready");
    if (state.status !== "ready") return;
    expect(state.versions.map((version) => version.encryptedSizeBytes)).toEqual([
      4200,
      undefined,
      undefined,
      undefined,
    ]);

    const view = new SynchVersionHistoryView(leaf, controller);
    await view.onOpen();

    const rowMetas = getCreatedElements()
      .filter((element) => element.classes.includes("synch-history-row-meta"))
      .map((element) => element.text);
    expect(rowMetas).toEqual([
      "Auto · Encrypted size 4.2 KB",
      t("version.beforeRestore"),
      t("version.manual"),
      t("version.deletedState"),
    ]);
  });

  it("registers file-menu and editor-menu items for TFile targets and opens inactive files", async () => {
    resetObsidianMocks();
    const host = createMockPlugin();
    const plugin = new SynchPlugin(host.app, host.manifest);
    const activeFile = Object.assign(new TFile(), { path: "active.md" });
    const clickedFile = Object.assign(new TFile(), { path: "other.md" });
    const folder = Object.assign(new TFolder(), { path: "Folder" });
    const openFile = vi.fn(async () => {});
    const openVersionHistoryPane = vi.fn(async () => {});
    const handlers = new Map<string, (...args: unknown[]) => void>();

    Object.assign(plugin.app, {
      workspace: {
        on: vi.fn((name: string, callback: (...args: unknown[]) => void) => {
          handlers.set(name, callback);
          return { name };
        }),
        getActiveFile: vi.fn(() => activeFile),
        getLeaf: vi.fn(() => ({ openFile })),
      },
    });

    plugin["registerVersionHistoryMenus"]({
      openVersionHistoryPane,
    } as never);

    expect(handlers.has("file-menu")).toBe(true);
    expect(handlers.has("editor-menu")).toBe(true);

    // Non-TFile targets should not receive a menu item.
    const folderMenu = createMenuMock();
    handlers.get("file-menu")!(folderMenu.menu, folder);
    expect(folderMenu.items).toHaveLength(0);

    const nullEditorMenu = createMenuMock();
    handlers.get("editor-menu")!(nullEditorMenu.menu, {}, { file: null });
    expect(nullEditorMenu.items).toHaveLength(0);

    // Clicking file-menu on a non-active TFile opens it, then opens the history pane.
    const fileMenu = createMenuMock();
    handlers.get("file-menu")!(fileMenu.menu, clickedFile);
    expect(fileMenu.items).toHaveLength(1);
    expect(fileMenu.items[0]).toMatchObject({
      title: t("version.viewHistory"),
      icon: "history",
    });
    fileMenu.items[0]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(openFile).toHaveBeenCalledWith(clickedFile);
    expect(openVersionHistoryPane).toHaveBeenCalledTimes(1);

    // Clicking editor-menu on the already-active TFile skips openFile.
    const editorMenu = createMenuMock();
    handlers.get("editor-menu")!(editorMenu.menu, {}, { file: activeFile });
    expect(editorMenu.items).toHaveLength(1);
    expect(editorMenu.items[0]).toMatchObject({
      title: t("version.viewHistory"),
      icon: "history",
    });
    editorMenu.items[0]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(openFile).toHaveBeenCalledTimes(1);
    expect(openVersionHistoryPane).toHaveBeenCalledTimes(2);
  });

  it("skips automatic fetches and DOM rebuilds while hidden across 10 file switches and fetches once on reveal", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("hidden");
    const workspace = createWorkspaceMock([leaf]);
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
      async (path) => ({
        path,
        dirty: false,
        versions: [createEntryVersion()],
        hasMore: false,
        nextBefore: null,
      }),
    );
    const controller = createController(workspace, {
      history: createHistoryMock({ list: listVersions }),
    });
    controller.updateStoreAvailability("ready");
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;
    const isShown = vi.spyOn(view.containerEl, "isShown").mockReturnValue(false);
    const emptySpy = vi.spyOn(view.contentEl, "empty");

    await view.onOpen();
    for (let i = 1; i <= 10; i++) {
      const file = Object.assign(new TFile(), { path: `note-${i}.md` });
      workspace.getActiveFile.mockReturnValue(file);
      controller.refreshViews();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    expect(listVersions).toHaveBeenCalledTimes(0);
    expect(emptySpy).toHaveBeenCalledTimes(0);

    // Revealing the pane via tab switch or sidebar expansion triggers one fetch and two renders.
    isShown.mockReturnValue(true);
    const refreshSpy = vi.spyOn(view, "refresh");
    controller.refreshVisibleViewsIfNeeded();
    await refreshSpy.mock.results[0]?.value;

    expect(listVersions).toHaveBeenCalledTimes(1);
    expect(listVersions).toHaveBeenCalledWith("note-10.md", { before: null, limit: 25 });
    expect(emptySpy).toHaveBeenCalledTimes(2);
    expect(getCreatedElementTexts()).toContain("note-10.md");

    // Repeated visibility events while already visible and up-to-date do not refetch.
    controller.refreshVisibleViewsIfNeeded();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(listVersions).toHaveBeenCalledTimes(1);
    expect(emptySpy).toHaveBeenCalledTimes(2);
  });

  it("refreshes a hidden pane once when revealed through openPane", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("hidden");
    const workspace = createWorkspaceMock([leaf]);
    const file = Object.assign(new TFile(), { path: "revealed.md" });
    workspace.getActiveFile.mockReturnValue(file);
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
      async (path) => ({
        path,
        dirty: false,
        versions: [createEntryVersion()],
        hasMore: false,
        nextBefore: null,
      }),
    );
    const controller = createController(workspace, {
      history: createHistoryMock({ list: listVersions }),
    });
    controller.updateStoreAvailability("ready");
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;
    const isShown = vi.spyOn(view.containerEl, "isShown").mockReturnValue(false);
    const emptySpy = vi.spyOn(view.contentEl, "empty");

    await view.onOpen();
    controller.refreshViews();
    expect(listVersions).toHaveBeenCalledTimes(0);
    expect(emptySpy).toHaveBeenCalledTimes(0);

    workspace.revealLeaf.mockImplementation(async () => {
      isShown.mockReturnValue(true);
    });
    await controller.openPane();

    expect(listVersions).toHaveBeenCalledExactlyOnceWith("revealed.md", { before: null, limit: 25 });
    expect(emptySpy).toHaveBeenCalledTimes(2);
    expect(getCreatedElementTexts()).toContain("revealed.md");
  });

  it("continues refreshing on each file-open when the pane is visible", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("visible");
    const workspace = createWorkspaceMock([leaf]);
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
      async (path) => ({
        path,
        dirty: false,
        versions: [createEntryVersion()],
        hasMore: false,
        nextBefore: null,
      }),
    );
    const controller = createController(workspace, {
      history: createHistoryMock({ list: listVersions }),
    });
    controller.updateStoreAvailability("ready");
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;

    for (const path of ["first.md", "second.md", "third.md"]) {
      workspace.getActiveFile.mockReturnValue(Object.assign(new TFile(), { path }));
      const refreshSpy = vi.spyOn(view, "refresh");
      controller.refreshViews();
      await refreshSpy.mock.results[0]?.value;
      refreshSpy.mockRestore();
    }

    expect(listVersions.mock.calls).toEqual([
      ["first.md", { before: null, limit: 25 }],
      ["second.md", { before: null, limit: 25 }],
      ["third.md", { before: null, limit: 25 }],
    ]);
  });

  it.each(["ready", "unavailable"] as const)(
    "defers store transition from checking to %s while hidden and renders current state on reveal",
    async (nextStatus) => {
      resetObsidianMocks();
      const leaf = createLeaf("transition");
      const workspace = createWorkspaceMock([leaf]);
      const file = Object.assign(new TFile(), { path: "startup.md" });
      workspace.getActiveFile.mockReturnValue(file);
      const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
        async (path) => ({
          path,
          dirty: false,
          versions: [createEntryVersion()],
          hasMore: false,
          nextBefore: null,
        }),
      );
      const controller = createController(workspace, {
        history: createHistoryMock({ list: listVersions }),
      });
      const view = new SynchVersionHistoryView(leaf, controller);
      leaf.view = view;

      // View opens while visible during startup ("checking"), then becomes hidden.
      await view.onOpen();
      expect(getCreatedElementTexts()).toContain(t("version.loadingHistory"));
      const isShown = vi.spyOn(view.containerEl, "isShown").mockReturnValue(false);
      const emptySpy = vi.spyOn(view.contentEl, "empty");

      controller.updateStoreAvailability(nextStatus);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(listVersions).not.toHaveBeenCalled();
      expect(emptySpy).not.toHaveBeenCalled();

      // Revealing the pane renders the current store state.
      isShown.mockReturnValue(true);
      const refreshSpy = vi.spyOn(view, "refresh");
      controller.refreshVisibleViewsIfNeeded();
      await refreshSpy.mock.results[0]?.value;

      if (nextStatus === "ready") {
        expect(listVersions).toHaveBeenCalledExactlyOnceWith("startup.md", { before: null, limit: 25 });
        expect(getCreatedElementTexts()).toContain("startup.md");
      } else {
        expect(listVersions).not.toHaveBeenCalled();
        expect(getCreatedElementTexts()).toContain("Connect and sign in before viewing version history.");
      }
    },
  );

  it("refreshes on reveal when active file path became stale without a prior refreshViews call", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("stale-path");
    const workspace = createWorkspaceMock([leaf]);
    workspace.getActiveFile.mockReturnValue(Object.assign(new TFile(), { path: "note-a.md" }));
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
      async (path) => ({
        path,
        dirty: false,
        versions: [createEntryVersion()],
        hasMore: false,
        nextBefore: null,
      }),
    );
    const controller = createController(workspace, {
      history: createHistoryMock({ list: listVersions }),
    });
    controller.updateStoreAvailability("ready");
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;

    await view.onOpen();
    expect(listVersions).toHaveBeenCalledExactlyOnceWith("note-a.md", { before: null, limit: 25 });

    const isShown = vi.spyOn(view.containerEl, "isShown").mockReturnValue(false);
    workspace.getActiveFile.mockReturnValue(Object.assign(new TFile(), { path: "note-b.md" }));

    isShown.mockReturnValue(true);
    const refreshSpy = vi.spyOn(view, "refresh");
    controller.refreshVisibleViewsIfNeeded();
    await refreshSpy.mock.results[0]?.value;

    expect(listVersions.mock.calls).toEqual([
      ["note-a.md", { before: null, limit: 25 }],
      ["note-b.md", { before: null, limit: 25 }],
    ]);
  });

  it("preserves manual refresh even when the view container is hidden", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("manual");
    const workspace = createWorkspaceMock([leaf]);
    workspace.getActiveFile.mockReturnValue(Object.assign(new TFile(), { path: "manual.md" }));
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
      async (path) => ({
        path,
        dirty: false,
        versions: [createEntryVersion()],
        hasMore: false,
        nextBefore: null,
      }),
    );
    const controller = createController(workspace, {
      history: createHistoryMock({ list: listVersions }),
    });
    controller.updateStoreAvailability("ready");
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;
    vi.spyOn(view.containerEl, "isShown").mockReturnValue(false);

    await view.refresh("manual");

    expect(listVersions).toHaveBeenCalledExactlyOnceWith("manual.md", { before: null, limit: 25 });
  });

  it("invalidates in-flight requests and clears pending state in onClose", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("closing");
    const workspace = createWorkspaceMock([leaf]);
    workspace.getActiveFile.mockReturnValue(Object.assign(new TFile(), { path: "closing.md" }));
    const deferred = Promise.withResolvers<Awaited<ReturnType<SyncHistory["versions"]["list"]>>>();
    const listVersions = vi.fn<SyncHistory["versions"]["list"]>(
      () => deferred.promise,
    );
    const controller = createController(workspace, {
      history: createHistoryMock({ list: listVersions }),
    });
    controller.updateStoreAvailability("ready");
    const view = new SynchVersionHistoryView(leaf, controller);
    leaf.view = view;
    const emptySpy = vi.spyOn(view.contentEl, "empty");

    const inFlight = view.onOpen();
    expect(emptySpy).toHaveBeenCalledTimes(1);

    await view.onClose();
    deferred.resolve({
      path: "closing.md",
      dirty: false,
      versions: [createEntryVersion()],
      hasMore: false,
      nextBefore: null,
    });
    await inFlight;

    // Late resolution after close must not trigger a post-close render.
    expect(emptySpy).toHaveBeenCalledTimes(1);

    controller.refreshViews();
    controller.refreshVisibleViewsIfNeeded();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(listVersions).toHaveBeenCalledTimes(1);
    expect(emptySpy).toHaveBeenCalledTimes(1);
  });

  it("shows loading state on the active preview button, blocks duplicate requests, and restores on completion", async () => {
    resetObsidianMocks();
    const version1: SynchEntryVersion = {
      versionId: "version-1", op: "upsert", reason: "auto", capturedAt: 1,
    };
    const version2: SynchEntryVersion = {
      versionId: "version-2", op: "upsert", reason: "manual", capturedAt: 2,
    };
    let resolvePreview!: (preview: {
      status: "text";
      path: string;
      reason: "auto";
      capturedAt: number;
      text: string;
    }) => void;
    const previewActiveFileVersion = vi.fn<VersionHistoryViewController["previewActiveFileVersion"]>(
      () => new Promise((resolve) => { resolvePreview = resolve; }),
    );
    const view = new SynchVersionHistoryView(createLeaf("history"), {
      listActiveFileVersions: async () => ({
        status: "ready",
        path: "note.md",
        dirty: false,
        versions: [version1, version2],
        hasMore: false,
        nextBefore: null,
      }),
      previewActiveFileVersion,
      restoreActiveFileVersion: vi.fn<VersionHistoryViewController["restoreActiveFileVersion"]>(),
    });

    await view.onOpen();

    const previewButton1 = view["previewButtons"].get(version1.versionId) as unknown as {
      text: string;
      disabled: boolean;
    };
    const previewButton2 = view["previewButtons"].get(version2.versionId) as unknown as {
      text: string;
      disabled: boolean;
    };
    expect(previewButton1.text).toBe(t("preview"));
    expect(previewButton1.disabled).toBe(false);

    const firstPreview = view["previewVersion"](version1);
    expect(previewButton1.text).toBe(t("preview.loading"));
    expect(previewButton1.disabled).toBe(true);
    expect(previewButton2.text).toBe(t("preview"));

    // Duplicate click on the same or another row is blocked while previewing.
    await view["previewVersion"](version1);
    await view["previewVersion"](version2);
    expect(previewActiveFileVersion).toHaveBeenCalledTimes(1);

    resolvePreview({
      status: "text",
      path: "note.md",
      reason: "auto",
      capturedAt: 1,
      text: "body",
    });
    await firstPreview;

    expect(previewButton1.text).toBe(t("preview"));
    expect(previewButton1.disabled).toBe(false);

    // Restores button label and shows notice if preview fails.
    previewActiveFileVersion.mockRejectedValueOnce(new Error("decryption failed"));
    await view["previewVersion"](version2);
    expect(previewButton2.text).toBe(t("preview"));
    expect(previewButton2.disabled).toBe(false);
    expect(getNotices()).toContainEqual({
      message: t("version.previewFailed", { message: "decryption failed" }),
      timeout: undefined,
    });
  });
});

describe("VersionPreviewModal", () => {
  it("toggles between Diff and Full text for Markdown and plain text previews", () => {
    resetObsidianMocks();
    const mdPreview: SynchVersionPreview = {
      status: "text",
      path: "Projects/Roadmap.md",
      reason: "auto",
      capturedAt: 1,
      text: "# Old Heading\n",
      currentText: "# Current Heading\n",
    };
    const modal = new VersionPreviewModal({} as App, mdPreview, { encryptedSizeBytes: 4200 });
    modal.open();

    // Starts in Diff mode with Diff/Full text toggle and Copy button, no Restore button.
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-diff"))).toBe(true);
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-restore"))).toBe(false);
    expect(getCreatedElements().find((el) => el.classes.includes("synch-preview-meta"))?.text).toContain("Encrypted size 4.2 KB");
    expect(getMarkdownRenderCalls()).toHaveLength(0);

    const fullButton = findCreatedElement(
      (el) => el.tag === "button" && el.text === t("version.previewFullText"),
    );
    const diffButton = findCreatedElement(
      (el) => el.tag === "button" && el.text === t("version.previewDiff"),
    );
    expect(fullButton).toBeDefined();
    expect(diffButton).toBeDefined();

    // Switch to Full text -> renders Markdown.
    fullButton!.click();
    expect(getMarkdownRenderCalls()).toHaveLength(1);
    expect(getMarkdownRenderCalls()[0]).toMatchObject({
      markdown: "# Old Heading\n",
      sourcePath: "Projects/Roadmap.md",
    });
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-diff"))).toBe(false);

    // Switch back to Diff -> renders line diff again.
    diffButton!.click();
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-diff"))).toBe(true);
    modal.close();

    // Plain text file renders <pre> in Full text mode.
    resetObsidianMocks();
    const txtModal = new VersionPreviewModal({} as App, {
      status: "text",
      path: "notes.txt",
      reason: "auto",
      capturedAt: 1,
      text: "old plain text",
      currentText: "new plain text",
    });
    txtModal.open();
    findCreatedElement(
      (el) => el.tag === "button" && el.text === t("version.previewFullText"),
    )!.click();
    expect(getMarkdownRenderCalls()).toHaveLength(0);
    expect(
      getCreatedElements().some(
        (el) => el.tag === "pre" && el.classes.includes("synch-preview-raw") && el.text === "old plain text",
      ),
    ).toBe(true);
    txtModal.close();
  });

  it("hides Diff toggle and Copy button on image and unavailable previews", () => {
    resetObsidianMocks();
    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const imageModal = new VersionPreviewModal({} as App, {
      status: "image",
      path: "photo.png",
      reason: "auto",
      capturedAt: 1,
      mimeType: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
    });
    imageModal.open();
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-toolbar"))).toBe(false);
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-copy"))).toBe(false);
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-mode-toggle"))).toBe(false);
    imageModal.close();
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:preview");

    resetObsidianMocks();
    const unavailableModal = new VersionPreviewModal(
      {} as App,
      {
        status: "unavailable",
        path: "archive.bin",
        reason: null,
        capturedAt: null,
        message: "Preview unavailable.",
      },
      { onRestore: vi.fn() },
    );
    unavailableModal.open();
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-mode-toggle"))).toBe(false);
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-copy"))).toBe(false);
    expect(getCreatedElements().some((el) => el.classes.includes("synch-preview-restore"))).toBe(true);
    unavailableModal.close();
  });

  it("copies version text to the clipboard and reports failures via Notice", async () => {
    resetObsidianMocks();
    const writeText = vi.fn(async () => {});
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { clipboard: { writeText } },
      configurable: true,
      writable: true,
    });

    try {
      const modal = new VersionPreviewModal({} as App, {
        status: "text",
        path: "note.md",
        reason: "auto",
        capturedAt: 1,
        text: "historical content",
        currentText: "current content",
      });
      modal.open();

      const copyButton = findCreatedElement(
        (el) => el.tag === "button" && el.classes.includes("synch-preview-copy"),
      );
      expect(copyButton).toBeDefined();
      copyButton!.click();
      await Promise.resolve();
      expect(writeText).toHaveBeenCalledWith("historical content");
      expect(getNotices().at(-1)?.message).toBe(t("version.previewCopied"));

      writeText.mockRejectedValueOnce(new Error("clipboard denied"));
      copyButton!.click();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(getNotices().at(-1)?.message).toBe(t("version.previewCopyFailed"));
      modal.close();
    } finally {
      if (originalNavigator) {
        Object.defineProperty(globalThis, "navigator", originalNavigator);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });

  it("confirms and dismisses the preview modal on restore, and disables restore when dirty", async () => {
    resetObsidianMocks();
    const version: SynchEntryVersion = {
      versionId: "version-1",
      op: "upsert",
      reason: "auto",
      capturedAt: 1,
      encryptedSizeBytes: 2048,
    };
    const restoreActiveFileVersion = vi.fn<VersionHistoryViewController["restoreActiveFileVersion"]>(
      async () => {},
    );
    const preview: SynchVersionPreview = {
      status: "text",
      path: "note.md",
      reason: "auto",
      capturedAt: 1,
      text: "old text",
      currentText: "new text",
    };

    // Clean state: restore opens confirm modal; Cancel keeps preview open; Confirm restores and closes preview.
    const cleanView = new SynchVersionHistoryView(createLeaf("history"), {
      listActiveFileVersions: async () => ({
        status: "ready",
        path: "note.md",
        dirty: false,
        versions: [version],
        hasMore: false,
        nextBefore: null,
      }),
      previewActiveFileVersion: async () => preview,
      restoreActiveFileVersion,
    });
    await cleanView.onOpen();
    await cleanView["previewVersion"](version);

    const previewModal = getOpenModals().find((modal) => modal instanceof VersionPreviewModal);
    expect(previewModal).toBeDefined();

    const restoreButton = findCreatedElement(
      (el) => el.tag === "button" && el.classes.includes("synch-preview-restore"),
    );
    expect(restoreButton).toBeDefined();
    expect(restoreButton!.disabled).toBe(false);

    // Cancel confirmation -> modal stays open.
    restoreButton!.click();
    await findLatestButton(t("cancel"))!.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(restoreActiveFileVersion).not.toHaveBeenCalled();
    expect(getOpenModals()).toContain(previewModal!);
    expect(restoreButton!.disabled).toBe(false);

    // Confirm -> restores version and closes preview modal.
    restoreButton!.click();
    await findLatestButton(t("version.restore"))!.click();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(restoreActiveFileVersion).toHaveBeenCalledTimes(1);
    expect(restoreActiveFileVersion).toHaveBeenCalledWith(version.versionId);
    expect(getOpenModals()).not.toContain(previewModal!);

    // Dirty state: modal Restore button is disabled and labeled "Sync first".
    resetObsidianMocks();
    const dirtyView = new SynchVersionHistoryView(createLeaf("history-dirty"), {
      listActiveFileVersions: async () => ({
        status: "ready",
        path: "note.md",
        dirty: true,
        versions: [version],
        hasMore: false,
        nextBefore: null,
      }),
      previewActiveFileVersion: async () => preview,
      restoreActiveFileVersion,
    });
    await dirtyView.onOpen();
    await dirtyView["previewVersion"](version);

    const dirtyRestoreButton = findCreatedElement(
      (el) => el.tag === "button" && el.classes.includes("synch-preview-restore"),
    );
    expect(dirtyRestoreButton).toBeDefined();
    expect(dirtyRestoreButton!.disabled).toBe(true);
    expect(dirtyRestoreButton!.text).toBe(t("version.syncFirst"));
    dirtyRestoreButton!.click();
    expect(restoreActiveFileVersion).toHaveBeenCalledTimes(1);
  });
});

function createMenuMock() {
  const items: Array<{ title?: string; icon?: string; click: () => void }> = [];
  const menu = {
    addItem(callback: (item: unknown) => void) {
      let clickHandler: () => void = () => {};
      const record: { title?: string; icon?: string; click: () => void } = {
        click: () => clickHandler(),
      };
      const itemApi = {
        setTitle(title: string) {
          record.title = title;
          return itemApi;
        },
        setIcon(icon: string) {
          record.icon = icon;
          return itemApi;
        },
        onClick(callbackFn: () => void) {
          clickHandler = callbackFn;
          return itemApi;
        },
      };
      callback(itemApi);
      items.push(record);
    },
  };
  return { menu, items };
}

async function previewTextVersion(cachedRead: ReturnType<typeof vi.fn>) {
  const activeFile = Object.assign(new TFile(), { path: "Folder/active.md" });
  const version = createEntryVersion();
  const workspace = createWorkspaceMock();
  workspace.getActiveFile.mockReturnValue(activeFile);
  const history = createHistoryMock({
    list: vi.fn(async () => ({
      path: activeFile.path,
      dirty: false,
      versions: [version],
      hasMore: false,
      nextBefore: null,
    })),
    preview: vi.fn<SyncHistory["versions"]["preview"]>(async () => ({
      status: "text",
      path: activeFile.path,
      reason: "auto",
      capturedAt: 1,
      text: "old body\n",
    })),
  });
  const controller = createController(workspace, { history, vault: { cachedRead } });
  controller.updateStoreAvailability("ready");
  await controller.listActiveFileVersions(null, 25);
  const preview = await controller.previewActiveFileVersion(version.versionId);
  return { activeFile, version, history, preview };
}

interface MockLeaf extends WorkspaceLeaf {
  id: string;
}

interface WorkspaceMock {
  leaves: MockLeaf[];
  detachedLeafIds: string[];
  ensureSideLeaf: ReturnType<typeof vi.fn>;
  getLeavesOfType: ReturnType<typeof vi.fn>;
  revealLeaf: ReturnType<typeof vi.fn>;
  getActiveFile: ReturnType<typeof vi.fn>;
}

function createController(
  workspace: WorkspaceMock,
  options: {
    history?: SyncHistory;
    vault?: {
      cachedRead: ReturnType<typeof vi.fn>;
    };
  } = {},
): SynchVersionHistoryController {
  return new SynchVersionHistoryController({
    plugin: {
      app: {
        workspace,
        vault:
          options.vault ??
          ({
            cachedRead: vi.fn(),
          } as unknown),
      },
    } as unknown as Plugin,
    history: options.history ?? createHistoryMock(),
    getSyncFileRules: () => DEFAULT_SYNC_FILE_RULES,
    hasAuthenticatedSession: () => true,
    hasConnectedRemoteVault: () => true,
    isSyncEnabled: () => true,
    refreshUi: vi.fn(),
  });
}

function createWorkspaceMock(initialLeaves: MockLeaf[] = []): WorkspaceMock {
  const workspace: WorkspaceMock = {
    leaves: [...initialLeaves],
    detachedLeafIds: [],
    ensureSideLeaf: vi.fn(async () => {
      const leaf = createLeaf(`created-${workspace.leaves.length + 1}`, workspace);
      workspace.leaves.push(leaf);
      return leaf;
    }),
    getLeavesOfType: vi.fn((viewType: string) => {
      return viewType === SYNCH_VERSION_HISTORY_VIEW_TYPE ? workspace.leaves : [];
    }),
    revealLeaf: vi.fn(async () => {}),
    getActiveFile: vi.fn(() => null),
  };

  for (const leaf of workspace.leaves) {
    attachLeafToWorkspace(leaf, workspace);
  }

  return workspace;
}

function createLeaf(id: string, workspace?: WorkspaceMock): MockLeaf {
  const leaf = { id, detach: vi.fn() } as unknown as MockLeaf;

  if (workspace) {
    attachLeafToWorkspace(leaf, workspace);
  }

  return leaf;
}

function attachLeafToWorkspace(leaf: MockLeaf, workspace: WorkspaceMock): void {
  leaf.detach = vi.fn(() => {
    workspace.detachedLeafIds.push(leaf.id);
    workspace.leaves = workspace.leaves.filter((candidate) => candidate !== leaf);
  });
}

function createHistoryMock(
  versions: Partial<SyncHistory["versions"]> = {},
  deleted: Partial<SyncHistory["deleted"]> = {},
): SyncHistory {
  return {
    versions: { list: vi.fn(), preview: vi.fn(), restore: vi.fn(), ...versions },
    deleted: { list: vi.fn(), preview: vi.fn(), restore: vi.fn(), purge: vi.fn(), ...deleted },
  };
}

function createEntryVersion(): Parameters<
  SyncHistory["versions"]["restore"]
>[1] {
  return {
    versionId: "version-1",
    sourceRevision: 1,
    op: "upsert",
    blobId: "blob-1",
    encryptedMetadata: "encrypted-metadata",
    reason: "auto",
    capturedAt: 1,
  };
}
