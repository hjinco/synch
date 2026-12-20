/** @jest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TFile, type WorkspaceLeaf } from "obsidian";

import { getNotices, resetObsidianMocks } from "../../test-stubs/obsidian";
import type { SynchConflictFile } from "../contracts";
import type { ConflictPreview } from "./conflict-preview";
import { openConfirmModal } from "../modals/confirm-modal";
import { SynchConflictView, type ConflictViewController } from "./conflict-view";

vi.mock("../modals/confirm-modal", () => ({ openConfirmModal: vi.fn() }));

const conflictA: SynchConflictFile = {
  originalPath: "Projects/Roadmap.md",
  copyPath: "Projects/Roadmap.sync-conflict-20261220-001.md",
  originalExists: true,
  originalSize: 100,
  copySize: 120,
  modifiedAt: 20,
};

const conflictB: SynchConflictFile = {
  originalPath: "Work/Notes.md",
  copyPath: "Work/Notes.sync-conflict-20261220-002.md",
  originalExists: true,
  originalSize: 80,
  copySize: 90,
  modifiedAt: 10,
};

function makePreview(conflict: SynchConflictFile): ConflictPreview {
  return {
    original: "orig\n",
    copy: "copy\n",
    merged: null,
    originalFile: { path: conflict.originalPath, bytes: new TextEncoder().encode("orig\n") },
    copyFile: { path: conflict.copyPath, bytes: new TextEncoder().encode("copy\n") },
  };
}

function createDomView(conflicts: SynchConflictFile[]) {
  const openFile = vi.fn(async () => undefined);
  const fileMap = new Map(
    conflicts.map((c) => [c.originalPath, Object.assign(new TFile(), { path: c.originalPath })]),
  );
  const controller: ConflictViewController = {
    listConflicts: vi.fn(async () => conflicts),
    previewConflict: vi.fn(async (copyPath: string) => {
      const match = conflicts.find((c) => c.copyPath === copyPath)!;
      return makePreview(match);
    }),
    resolveConflict: vi.fn(async () => {}),
    hideConflict: vi.fn(),
  };
  const view = new SynchConflictView({} as WorkspaceLeaf, controller);
  const root = createEl("div");
  Object.assign(view, {
    contentEl: root,
    app: {
      vault: {
        getAbstractFileByPath: (path: string) => fileMap.get(path) ?? null,
      },
      workspace: {
        getLeaf: () => ({ openFile }),
      },
    },
  });
  return { view, root, controller, openFile };
}

describe("SynchConflictView bulk actions and keyboard controls", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetObsidianMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("supports Select all, bulk confirmation, and reports per-file failures", async () => {
    const { view, root, controller } = createDomView([conflictA, conflictB]);
    await view.refresh();

    // Initially no bulk bar
    expect(root.querySelector(".synch-conflict-bulk-bar")).toBeNull();

    // Click "Select all"
    const selectAll = root.querySelector(".synch-conflict-select-all input") as HTMLInputElement;
    selectAll.checked = true;
    selectAll.dispatchEvent(new Event("change"));

    const bulkBar = root.querySelector(".synch-conflict-bulk-bar");
    expect(bulkBar).not.toBeNull();
    expect(bulkBar?.querySelector(".synch-conflict-bulk-count")?.textContent).toBe("2 selected");

    const bulkButtons = Array.from(bulkBar!.querySelectorAll("button"));
    expect(bulkButtons.map((b) => b.textContent)).toEqual([
      "Keep original (2)",
      "Keep copy (2)",
    ]);

    // Simulate second file failing CAS validation
    vi.mocked(openConfirmModal).mockResolvedValueOnce(true);
    vi.mocked(controller.resolveConflict)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("The files changed."));

    bulkButtons[0]!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(openConfirmModal).toHaveBeenCalledOnce();
    expect(controller.resolveConflict).toHaveBeenCalledTimes(2);
    const notices = getNotices();
    expect(notices[notices.length - 1]?.message).toContain("Resolved 1 conflict");
    expect(notices[notices.length - 1]?.message).toContain("1 skipped");
    expect(notices[notices.length - 1]?.message).toContain("Work/Notes.md");
  });

  it("activates refresh, file link, and dismiss with Enter and Space keys", async () => {
    const { view, root, controller, openFile } = createDomView([conflictA]);
    await view.refresh();
    vi.mocked(controller.listConflicts).mockClear();

    // Refresh via Enter
    const refresh = root.querySelector(".synch-conflict-refresh") as HTMLElement;
    const enterEvent = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    refresh.dispatchEvent(enterEvent);
    expect(enterEvent.defaultPrevented).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.listConflicts).toHaveBeenCalledOnce();

    // File link via Space
    const fileLink = root.querySelector(".synch-conflict-row-name") as HTMLElement;
    const spaceEvent = new KeyboardEvent("keydown", { key: " ", cancelable: true });
    fileLink.dispatchEvent(spaceEvent);
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(openFile).toHaveBeenCalledOnce();

    // Dismiss via Enter
    const dismiss = root.querySelector(".synch-conflict-dismiss") as HTMLElement;
    const dismissEvent = new KeyboardEvent("keydown", { key: "Enter", cancelable: true });
    dismiss.dispatchEvent(dismissEvent);
    expect(dismissEvent.defaultPrevented).toBe(true);
    expect(controller.hideConflict).toHaveBeenCalledWith(conflictA.copyPath);
  });
});
