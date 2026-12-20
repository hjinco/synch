import { DEFAULT_SYNC_FILE_RULES } from "@synch/sync-runtime/rules";
import { TFile, type Plugin, type WorkspaceLeaf } from "obsidian";
import { describe, expect, it, vi } from "bun:test";

import { t } from "../../i18n";
import {
  buttonTexts, findLatestButton, getCreatedElementTexts, getNotices, resetObsidianMocks,
} from "../../test-stubs/obsidian";
import type { SynchEntryVersion } from "../contracts";
import type { VersionHistorySyncPort } from "./sync-port";
import { SynchVersionHistoryController } from "./version-history-controller";
import {
  SYNCH_VERSION_HISTORY_VIEW_TYPE, SynchVersionHistoryView, type VersionHistoryViewController,
} from "./version-history-view";

describe("SynchVersionHistoryController", () => {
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
    const listVersions = vi.fn<VersionHistorySyncPort["listEntryVersionsForPath"]>(
      async (path, before) => ({
        path,
        dirty: false,
        versions: [before ? olderVersion : latestVersion],
        hasMore: !before,
        nextBefore: before ? null : cursor,
      }),
    );
    const restoreVersion = vi.fn<VersionHistorySyncPort["restoreEntryVersionForPath"]>();
    const controller = createController(workspace, {
      syncController: createSyncControllerMock({
        listEntryVersionsForPath: listVersions,
        restoreEntryVersionForPath: restoreVersion,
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
    await controller.listActiveFileVersions(cursor, 25);
    controller.updateStoreAvailability("unavailable");
    controller.updateStoreAvailability("ready");

    expect(listVersions.mock.calls).toEqual([[file.path, null, 25], [file.path, cursor, 25]]);
    await controller.restoreActiveFileVersion(olderVersion.versionId);
    expect(restoreVersion).toHaveBeenCalledWith(file.path, olderVersion);
  });

  it("reloads an open history pane after an offline startup when the store becomes available", async () => {
    resetObsidianMocks();
    const leaf = createLeaf("restored");
    const workspace = createWorkspaceMock([leaf]);
    const file = Object.assign(new TFile(), { path: "offline.md" });
    workspace.getActiveFile.mockReturnValue(file);
    const listVersions = vi.fn<VersionHistorySyncPort["listEntryVersionsForPath"]>()
      .mockResolvedValue(null);
    const controller = createController(workspace, {
      syncController: createSyncControllerMock({ listEntryVersionsForPath: listVersions }),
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
    expect(listVersions).toHaveBeenCalledExactlyOnceWith(file.path, null, 25);
  });

  it.each(["delete", "upsert"] as const)("confirms the effect of a %s version before restoring", async op => {
    resetObsidianMocks();
    const deleted = op === "delete";
    const version: SynchEntryVersion = {
      versionId: "version-1", sourceRevision: 1, op, hasBlob: !deleted, reason: "before_restore", capturedAt: 1,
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

  it("includes current file text when previewing an active text version", async () => {
    const cachedRead = vi.fn(async () => "current body\n");
    const { activeFile, version, syncController, preview } = await previewTextVersion(cachedRead);

    expect(syncController.previewEntryVersionForPath).toHaveBeenCalledWith(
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

  it("shows loading state on the active preview button, blocks duplicate requests, and restores on completion", async () => {
    resetObsidianMocks();
    const version1: SynchEntryVersion = {
      versionId: "version-1", sourceRevision: 1, op: "upsert", hasBlob: true, reason: "auto", capturedAt: 1,
    };
    const version2: SynchEntryVersion = {
      versionId: "version-2", sourceRevision: 2, op: "upsert", hasBlob: true, reason: "manual", capturedAt: 2,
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

async function previewTextVersion(cachedRead: ReturnType<typeof vi.fn>) {
  const activeFile = Object.assign(new TFile(), { path: "Folder/active.md" });
  const version = createEntryVersion();
  const workspace = createWorkspaceMock();
  workspace.getActiveFile.mockReturnValue(activeFile);
  const syncController = createSyncControllerMock({
    listEntryVersionsForPath: vi.fn(async () => ({
      path: activeFile.path,
      dirty: false,
      versions: [version],
      hasMore: false,
      nextBefore: null,
    })),
    previewEntryVersionForPath: vi.fn<VersionHistorySyncPort["previewEntryVersionForPath"]>(async () => ({
      status: "text",
      path: activeFile.path,
      reason: "auto",
      capturedAt: 1,
      text: "old body\n",
    })),
  });
  const controller = createController(workspace, { syncController, vault: { cachedRead } });
  controller.updateStoreAvailability("ready");
  await controller.listActiveFileVersions(null, 25);
  const preview = await controller.previewActiveFileVersion(version.versionId);
  return { activeFile, version, syncController, preview };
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
    syncController?: VersionHistorySyncPort;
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
    syncController: options.syncController ?? ({} as VersionHistorySyncPort),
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

function createSyncControllerMock(
  overrides: Partial<VersionHistorySyncPort>,
): VersionHistorySyncPort {
  return overrides as VersionHistorySyncPort;
}

function createEntryVersion(): Parameters<
  VersionHistorySyncPort["restoreEntryVersionForPath"]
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
