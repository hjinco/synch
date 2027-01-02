/** @jest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TFile, type WorkspaceLeaf } from "obsidian";

import { t } from "../../i18n";
import { getNotices, resetObsidianMocks } from "../../test-stubs/obsidian";
import type { SynchConflictFile } from "../contracts";
import type { ConflictPreview } from "./conflict-preview";
import type { ConflictPreviewModalOptions } from "./conflict-preview-modal";
import { openConfirmModal } from "../modals/confirm-modal";
import { SynchConflictView, type ConflictViewController } from "./conflict-view";

const { showComparison } = vi.hoisted(() => ({ showComparison: vi.fn() }));
vi.mock("./conflict-preview-modal", () => ({
  ConflictPreviewModal: class {
    constructor(_app: unknown, options: ConflictPreviewModalOptions) {
      showComparison(options);
    }
    open() {}
  },
}));
vi.mock("../modals/confirm-modal", () => ({ openConfirmModal: vi.fn() }));

const conflict: SynchConflictFile = {
  originalPath: "note.md",
  copyPath: "note.sync-conflict-20260424-001419.md",
  originalExists: true,
  originalSize: 4,
  copySize: 9,
  modifiedAt: 2,
};

// Access UI handlers without needing a browser DOM in the Obsidian test stub.
type ViewHandlers = {
  render(): void;
  openPreview(conflict: SynchConflictFile): Promise<void>;
};

const displayed = {
  original: "one\n", copy: "one\ncopy\n", merged: "one\ncopy\n",
  originalFile: { path: "note.md", bytes: new TextEncoder().encode("one\n") },
  copyFile: { path: conflict.copyPath, bytes: new TextEncoder().encode("one\ncopy\n") },
};

function fixture() {
  const controller: ConflictViewController = {
    listConflicts: vi.fn(async () => [conflict]),
    previewConflict: vi.fn(async () => displayed),
    resolveConflict: vi.fn(async () => {}),
    hideConflict: vi.fn(),
  };
  const view = new SynchConflictView({} as WorkspaceLeaf, controller);
  const handlers = view as unknown as ViewHandlers;
  vi.spyOn(handlers, "render").mockImplementation(() => {});
  vi.spyOn(view, "refresh").mockResolvedValue(undefined);
  return { controller, view, handlers };
}

describe("SynchConflictView merge confirmation", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it.each(["keep-original", "keep-copy", "merge"] as const)("passes the exact displayed snapshot through confirmation for %s", async (action) => {
    const { controller, handlers } = fixture();
    let confirm!: (accepted: boolean) => void;
    vi.mocked(openConfirmModal).mockReturnValueOnce(
      new Promise<boolean>((resolve) => { confirm = resolve; }),
    );

    await handlers.openPreview(conflict);
    const options = showComparison.mock.calls[0][0] as ConflictPreviewModalOptions;
    expect(options.preview).toBe(displayed);
    options.onChoose(action);
    expect(controller.resolveConflict).not.toHaveBeenCalled();
    // A later preview must not replace what the user saw while confirming.
    vi.mocked(controller.previewConflict).mockResolvedValue({
      ...displayed, original: "other\n", copy: "other\ncopy\n", merged: "other\ncopy\n",
    });
    const resolved = Promise.withResolvers<void>();
    vi.mocked(controller.resolveConflict).mockImplementationOnce(async () => resolved.resolve());
    confirm(true);

    await resolved.promise;
    expect(controller.resolveConflict).toHaveBeenCalledOnce();
    expect(controller.resolveConflict).toHaveBeenCalledWith(conflict.copyPath, action, displayed);
    expect(vi.mocked(controller.resolveConflict).mock.calls[0][2]).toBe(displayed);
    expect(controller.previewConflict).toHaveBeenCalledOnce();
  });

  it("applies custom hunk merge in one step without opening a second confirmation modal", async () => {
    const { controller, handlers } = fixture();
    const resolved = Promise.withResolvers<void>();
    vi.mocked(controller.resolveConflict).mockImplementationOnce(async () => resolved.resolve());

    await handlers.openPreview(conflict);
    const options = showComparison.mock.calls[0][0] as ConflictPreviewModalOptions;
    options.onChoose({ type: "merge-custom", mergedText: "combined\n" });

    await resolved.promise;
    expect(openConfirmModal).not.toHaveBeenCalled();
    expect(controller.resolveConflict).toHaveBeenCalledOnce();
    expect(controller.resolveConflict).toHaveBeenCalledWith(
      conflict.copyPath,
      { type: "merge-custom", mergedText: "combined\n" },
      displayed,
    );
  });
});


describe("conflict list refresh scheduling", () => {
  afterEach(() => { vi.useRealTimers(); });

  function refreshFixture() {
    const result = fixture();
    vi.mocked(result.view.refresh).mockRestore();
    return result;
  }

  it("coalesces a burst of relevant events and ignores unrelated edits", async () => {
    vi.useFakeTimers();
    const { controller, view } = refreshFixture();
    await view.refresh();
    vi.mocked(controller.listConflicts).mockClear();
    view.queueRefresh(["unrelated.md"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.listConflicts).not.toHaveBeenCalled();
    for (let i = 0; i < 100; i++) view.queueRefresh([conflict.originalPath]);
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.listConflicts).toHaveBeenCalledOnce();
    expect(controller.previewConflict).not.toHaveBeenCalled();
  });

  it("refreshes for newly created copies, old rename paths, and folders", async () => {
    vi.useFakeTimers();
    const { controller, view } = refreshFixture();
    await view.refresh();
    for (const paths of [["new.sync-conflict-20261029-121000.md"], ["moved.md", conflict.originalPath], undefined]) {
      vi.mocked(controller.listConflicts).mockClear();
      view.queueRefresh(paths);
      await vi.advanceTimersByTimeAsync(100);
      expect(controller.listConflicts).toHaveBeenCalledOnce();
    }
  });

  it("cancels queued work when the pane closes", async () => {
    vi.useFakeTimers();
    const { controller, view } = refreshFixture();
    view.queueRefresh();
    await view.onClose();
    await vi.advanceTimersByTimeAsync(100);
    expect(controller.listConflicts).not.toHaveBeenCalled();
  });

  it("does not publish a stale refresh after the pane closes", async () => {
    const { controller, view, handlers } = refreshFixture();
    let complete!: (files: typeof conflict[]) => void;
    vi.mocked(controller.listConflicts).mockReturnValueOnce(new Promise((resolve) => { complete = resolve; }));
    const pending = view.refresh();
    vi.mocked(handlers.render).mockClear();
    await view.onClose();
    complete([conflict]);
    await pending;
    expect(handlers.render).not.toHaveBeenCalled();
  });
});

describe("SynchConflictView accessible native buttons", () => {
  function domFixture(conflicts: SynchConflictFile[] = [conflict]) {
    const openFile = vi.fn(async () => {});
    const openedFiles = new Map<string, TFile>();
    for (const item of conflicts) {
      if (item.originalExists) {
        openedFiles.set(item.originalPath, Object.assign(new TFile(), { path: item.originalPath }));
      }
      openedFiles.set(item.copyPath, Object.assign(new TFile(), { path: item.copyPath }));
    }
    const controller: ConflictViewController = {
      listConflicts: vi.fn(async () => conflicts),
      previewConflict: vi.fn(),
      resolveConflict: vi.fn(async () => {}),
      hideConflict: vi.fn(),
    };
    const view = new SynchConflictView({} as WorkspaceLeaf, controller);
    view.contentEl = createEl("div");
    Object.assign(view, {
      app: {
        vault: {
          getAbstractFileByPath: (path: string) => openedFiles.get(path) ?? null,
        },
        workspace: {
          getLeaf: () => ({ openFile }),
        },
      },
    });
    return { controller, openFile, openedFiles, view };
  }

  it("renders refresh, file opener, and dismiss controls as native buttons with accessible names", async () => {
    const nestedConflict: SynchConflictFile = {
      ...conflict,
      originalPath: "folder/note.md",
      copyPath: "folder/note.sync-conflict-20260424-001419.md",
    };
    const { controller, openFile, openedFiles, view } = domFixture([nestedConflict]);

    await view.refresh();

    expect(Array.from(view.contentEl.querySelectorAll("button"), (button) => button.getAttribute("aria-label")))
      .toEqual([t("refresh"), nestedConflict.originalPath, t("conflict.dismiss"), `${t("conflict.resolve")}…`]);
    const refresh = view.contentEl.querySelector(".synch-conflict-refresh");
    expect(refresh).toBeInstanceOf(HTMLButtonElement);
    if (!(refresh instanceof HTMLButtonElement)) throw new Error("Missing refresh button");
    expect(refresh.type).toBe("button");
    expect(refresh.getAttribute("type")).toBe("button");
    expect(refresh.getAttribute("aria-label")).toBe(t("refresh"));
    expect(refresh.disabled).toBe(false);
    expect(refresh.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(refresh.firstElementChild?.getAttribute("data-icon")).toBe("refresh-cw");

    const name = view.contentEl.querySelector(".synch-conflict-row-name");
    expect(name).toBeInstanceOf(HTMLButtonElement);
    if (!(name instanceof HTMLButtonElement)) throw new Error("Missing file opener button");
    expect(name.type).toBe("button");
    expect(name.getAttribute("type")).toBe("button");
    expect(name.textContent).toBe("note.md");
    expect(name.getAttribute("aria-label")).toBe("folder/note.md");

    name.click();
    await Promise.resolve();
    expect(openFile).toHaveBeenCalledWith(openedFiles.get("folder/note.md"));

    const dismiss = view.contentEl.querySelector(".synch-conflict-dismiss");
    expect(dismiss).toBeInstanceOf(HTMLButtonElement);
    if (!(dismiss instanceof HTMLButtonElement)) throw new Error("Missing dismiss button");
    expect(dismiss.type).toBe("button");
    expect(dismiss.getAttribute("type")).toBe("button");
    expect(dismiss.getAttribute("aria-label")).toBe(t("conflict.dismiss"));
    expect(dismiss.firstElementChild?.getAttribute("aria-hidden")).toBe("true");
    expect(dismiss.firstElementChild?.getAttribute("data-icon")).toBe("x");

    vi.mocked(controller.listConflicts).mockClear();
    dismiss.click();
    await Promise.resolve();
    expect(controller.hideConflict).toHaveBeenCalledWith(nestedConflict.copyPath);
    expect(controller.listConflicts).toHaveBeenCalledOnce();
  });

  it("loads a comparison only on demand and prevents duplicate previews", async () => {
    showComparison.mockClear();
    const { controller, view } = domFixture([conflict, { ...conflict, copyPath: "other.md" }]);
    const pending = Promise.withResolvers<ConflictPreview>();
    vi.mocked(controller.previewConflict).mockReturnValueOnce(pending.promise);
    await view.refresh();
    expect(controller.previewConflict).not.toHaveBeenCalled();

    const buttons = () => view.contentEl.querySelectorAll<HTMLButtonElement>("button.synch-conflict-action");
    expect(buttons()[0].type).toBe("button");
    buttons()[0].click();
    expect(buttons()[0].disabled).toBe(true);
    expect(buttons()[0].textContent).toBe(t("preview.loading"));
    expect(buttons()[1].textContent).toBe(`${t("conflict.resolve")}…`);
    buttons()[0].click();
    buttons()[1].click();
    expect(controller.previewConflict).toHaveBeenCalledOnce();
    expect(controller.previewConflict).toHaveBeenCalledWith(conflict.copyPath);

    pending.resolve(displayed);
    await pending.promise;
    await Promise.resolve();
    expect(showComparison).toHaveBeenCalledOnce();
    expect(buttons()[0].disabled).toBe(false);
    expect(buttons()[0].textContent).toBe(`${t("conflict.resolve")}…`);
    expect(controller.resolveConflict).not.toHaveBeenCalled();
  });

  it("restores the resolve button and reports preview failures", async () => {
    resetObsidianMocks();
    const { view, controller } = domFixture();
    vi.mocked(controller.previewConflict).mockRejectedValueOnce(new Error("Disk busy"));
    await view.refresh();
    const resolve = () => view.contentEl.querySelector<HTMLButtonElement>(".synch-conflict-action")!;
    resolve().click();
    expect(resolve().disabled).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(resolve().disabled).toBe(false);
    expect(getNotices().at(-1)?.message).toBe(t("conflict.resolveFailed", { message: "Disk busy" }));
  });

  it("disables the refresh button while loading and restores focus when refresh finishes", async () => {
    const { controller, view } = domFixture([conflict]);
    document.body.append(view.contentEl);
    try {
      await view.refresh();

      let resolveRefresh!: (files: SynchConflictFile[]) => void;
      vi.mocked(controller.listConflicts).mockImplementationOnce(
        () => new Promise((resolve) => { resolveRefresh = resolve; }),
      );

      const initialRefresh = view.contentEl.querySelector(".synch-conflict-refresh");
      if (!(initialRefresh instanceof HTMLButtonElement)) throw new Error("Missing refresh button");
      initialRefresh.focus();
      expect(document.activeElement).toBe(initialRefresh);

      initialRefresh.click();

      const loadingRefresh = view.contentEl.querySelector(".synch-conflict-refresh");
      if (!(loadingRefresh instanceof HTMLButtonElement)) throw new Error("Missing loading refresh button");
      expect(loadingRefresh.disabled).toBe(true);
      expect(loadingRefresh.hasAttribute("disabled")).toBe(true);

      // Clicking while disabled must not trigger a second listConflicts call.
      loadingRefresh.click();
      expect(controller.listConflicts).toHaveBeenCalledTimes(2);

      resolveRefresh([conflict]);
      await Promise.resolve();
      await Promise.resolve();

      const completedRefresh = view.contentEl.querySelector(".synch-conflict-refresh");
      if (!(completedRefresh instanceof HTMLButtonElement)) throw new Error("Missing completed refresh button");
      expect(completedRefresh.disabled).toBe(false);
      expect(document.activeElement).toBe(completedRefresh);
    } finally {
      view.contentEl.remove();
    }
  });
});
