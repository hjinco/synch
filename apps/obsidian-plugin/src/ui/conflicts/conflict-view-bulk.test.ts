/** @jest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { WorkspaceLeaf } from "obsidian";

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
  view.contentEl = root;
  const runConfirmedBatch = async (button: HTMLButtonElement) => {
    const refreshed = Promise.withResolvers<void>();
    vi.mocked(controller.listConflicts).mockImplementationOnce(async () => {
      refreshed.resolve();
      return conflicts;
    });
    vi.mocked(openConfirmModal).mockResolvedValueOnce(true);
    button.click();
    await refreshed.promise;
  };
  return { view, root, controller, runConfirmedBatch };
}

function selectAll(root: HTMLElement) {
  const checkbox = root.querySelector<HTMLInputElement>(".synch-conflict-select-all input")!;
  checkbox.checked = true;
  checkbox.dispatchEvent(new Event("change"));
}

describe("SynchConflictView bulk actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetObsidianMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("preserves list scroll position through row and select-all changes", async () => {
    const { view, root } = createDomView([conflictA, conflictB]);
    await view.refresh();
    const list = () => root.querySelector<HTMLElement>(".synch-conflict-list")!;
    list().scrollTop = 500;
    const checkbox = root.querySelector<HTMLInputElement>(".synch-conflict-row-checkbox")!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change"));
    expect(list().scrollTop).toBe(500);
    selectAll(root);
    expect(list().scrollTop).toBe(500);
  });

  it("requires one copy per original only when replacing originals", async () => {
    const older = { ...conflictA, copyPath: "Projects/Roadmap.sync-conflict-20261219-001.md" };
    const { view, root, controller, runConfirmedBatch } = createDomView([conflictA, older]);
    await view.refresh();
    selectAll(root);
    const buttons = root.querySelectorAll<HTMLButtonElement>(".synch-conflict-bulk-actions button");
    buttons[1]!.click();
    expect(openConfirmModal).not.toHaveBeenCalled();
    expect(controller.resolveConflict).not.toHaveBeenCalled();
    expect(getNotices().at(-1)?.message).toBe("Select only one conflict copy per original file.");

    await runConfirmedBatch(buttons[0]!);
    expect(controller.resolveConflict).toHaveBeenCalledTimes(2);
  });

  it("captures every pair before confirmation and never writes on cancellation", async () => {
    const { view, root, controller } = createDomView([conflictA, conflictB]);
    await view.refresh();
    selectAll(root);
    const prompted = Promise.withResolvers<number>();
    vi.mocked(openConfirmModal).mockImplementationOnce(async () => {
      prompted.resolve(vi.mocked(controller.previewConflict).mock.calls.length);
      return false;
    });
    root.querySelector<HTMLButtonElement>(".synch-conflict-bulk-actions button")!.click();
    expect(await prompted.promise).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(controller.resolveConflict).not.toHaveBeenCalled();
    expect(root.querySelector<HTMLButtonElement>(".synch-conflict-bulk-actions button")?.disabled).toBe(false);
  });

  it("supports Select all, bulk confirmation, and reports per-file failures", async () => {
    const { view, root, controller, runConfirmedBatch } = createDomView([conflictA, conflictB]);
    await view.refresh();

    // Initially no bulk bar
    expect(root.querySelector(".synch-conflict-bulk-bar")).toBeNull();

    selectAll(root);

    const bulkBar = root.querySelector(".synch-conflict-bulk-bar");
    expect(bulkBar).not.toBeNull();
    expect(bulkBar?.querySelector(".synch-conflict-bulk-count")?.textContent).toBe("2 selected");

    const bulkButtons = Array.from(bulkBar!.querySelectorAll("button"));
    expect(bulkButtons.map((b) => b.textContent)).toEqual([
      "Keep original (2)",
      "Keep copy (2)",
    ]);

    // Simulate second file failing CAS validation
    vi.mocked(controller.resolveConflict)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("The files changed."));

    await runConfirmedBatch(bulkButtons[0]!);

    expect(openConfirmModal).toHaveBeenCalledOnce();
    expect(controller.previewConflict).toHaveBeenCalledTimes(2);
    expect(controller.resolveConflict).toHaveBeenCalledWith(
      conflictA.copyPath, "keep-original", expect.objectContaining({ kind: "bulk" }),
    );
    expect(controller.resolveConflict).toHaveBeenCalledTimes(2);
    const notices = getNotices();
    expect(notices[notices.length - 1]?.message).toContain("Resolved 1 conflict");
    expect(notices[notices.length - 1]?.message).toContain("1 skipped");
    expect(notices[notices.length - 1]?.message).toContain("Work/Notes.md");
  });
});
