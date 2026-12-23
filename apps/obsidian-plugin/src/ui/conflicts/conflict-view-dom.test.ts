/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import { TFile, type App, type WorkspaceLeaf } from "obsidian";

import { t } from "../../i18n";
import { getNotices, resetObsidianMocks } from "../../test-stubs/obsidian";
import type { SynchConflictFile } from "../contracts";
import type { ConflictPreviewModalOptions } from "./conflict-preview-modal";
import type { ConflictPreview } from "./conflict-preview";
import { SynchConflictView, type ConflictViewController } from "./conflict-view";

const { openedModals } = vi.hoisted(() => ({
  openedModals: [] as ConflictPreviewModalOptions[],
}));

vi.mock("./conflict-preview-modal", () => ({
  ConflictPreviewModal: class {
    constructor(
      _app: unknown,
      private readonly options: ConflictPreviewModalOptions,
    ) {}
    open() {
      openedModals.push(this.options);
    }
  },
}));

const firstConflict: SynchConflictFile = {
  originalPath: "Projects/Q4 Launch Plan.md",
  copyPath: "Projects/Q4 Launch Plan.sync-conflict-20261220-100000.md",
  originalExists: true,
  originalSize: 3900,
  copySize: 4200,
  modifiedAt: Date.UTC(2026, 11, 20, 10, 0),
};

const secondConflict: SynchConflictFile = {
  originalPath: "Work/Meeting Notes.md",
  copyPath: "Work/Meeting Notes.sync-conflict-20261220-090000.md",
  originalExists: true,
  originalSize: 1500,
  copySize: 1800,
  modifiedAt: Date.UTC(2026, 11, 20, 9, 0),
};

function enhanceElement<T extends HTMLElement>(el: T): T {
  const createElImpl = (
    tag: string,
    opts?: { cls?: string; text?: string; attr?: Record<string, string> },
  ): HTMLElement => {
    const child = enhanceElement(document.createElement(tag));
    if (opts?.cls) {
      for (const part of opts.cls.split(/\s+/).filter(Boolean)) {
        child.classList.add(part);
      }
    }
    if (opts?.text !== undefined) {
      child.textContent = opts.text;
    }
    if (opts?.attr) {
      for (const [key, value] of Object.entries(opts.attr)) {
        child.setAttribute(key, value);
      }
    }
    el.appendChild(child);
    return child;
  };
  Object.assign(el, {
    empty: () => {
      el.innerHTML = "";
    },
    addClass: (...classes: string[]) => {
      for (const cls of classes) {
        for (const part of cls.split(/\s+/).filter(Boolean)) {
          el.classList.add(part);
        }
      }
    },
    setText: (text: string) => {
      el.textContent = text;
    },
    createEl: createElImpl,
    createDiv: (opts?: { cls?: string; text?: string; attr?: Record<string, string> }) =>
      createElImpl("div", opts),
    createSpan: (opts?: { cls?: string; text?: string; attr?: Record<string, string> }) =>
      createElImpl("span", opts),
  });
  return el;
}

function createDomView(overrides: Partial<ConflictViewController> = {}) {
  const openedFiles: string[] = [];
  const file = Object.assign(new TFile(), { path: firstConflict.originalPath });
  const preview: ConflictPreview = {
    original: "one\n",
    copy: "one\ntwo\n",
    merged: "one\ntwo\n",
    originalFile: { path: firstConflict.originalPath, bytes: new TextEncoder().encode("one\n") },
    copyFile: { path: firstConflict.copyPath, bytes: new TextEncoder().encode("one\ntwo\n") },
  };
  const controller: ConflictViewController = {
    listConflicts: vi.fn(async () => [firstConflict, secondConflict]),
    previewConflict: vi.fn(async () => preview),
    resolveConflict: vi.fn(async () => {}),
    hideConflict: vi.fn(),
    ...overrides,
  };
  const view = new SynchConflictView({} as WorkspaceLeaf, controller);
  Object.assign(view, {
    contentEl: enhanceElement(document.createElement("div")),
    app: {
      vault: {
        getAbstractFileByPath: (path: string) =>
          path === firstConflict.originalPath ? file : null,
      },
      workspace: {
        getLeaf: () => ({
          openFile: async (target: { path: string }) => {
            openedFiles.push(target.path);
          },
        }),
      },
    } as unknown as App,
  });
  return { view, controller, preview, openedFiles };
}

describe("SynchConflictView native keyboard controls and preview guard", () => {
  beforeEach(() => {
    openedModals.length = 0;
    resetObsidianMocks();
  });

  it("renders native type=button elements in Tab order for refresh, file name, dismiss, and resolve", async () => {
    const { view, controller, openedFiles } = createDomView();
    await view.onOpen();

    const buttons = Array.from(view.contentEl.querySelectorAll("button"));
    // Header refresh + 3 buttons per row (file name, dismiss, resolve) * 2 rows = 7 buttons.
    expect(buttons).toHaveLength(7);
    for (const button of buttons) {
      expect(button.getAttribute("type")).toBe("button");
    }

    // Verify no legacy role="button" or role="link" divs remain.
    expect(view.contentEl.querySelectorAll("div[role='button'], div[role='link']")).toHaveLength(0);

    const [refreshBtn, nameBtn, dismissBtn, resolveBtn] = buttons;
    expect(refreshBtn?.classList.contains("synch-conflict-refresh")).toBe(true);
    expect(nameBtn?.classList.contains("synch-conflict-row-name")).toBe(true);
    expect(nameBtn?.textContent).toBe("Q4 Launch Plan.md");
    expect(dismissBtn?.classList.contains("synch-conflict-dismiss")).toBe(true);
    expect(resolveBtn?.classList.contains("synch-conflict-action")).toBe(true);
    expect(resolveBtn?.textContent).toBe(`${t("conflict.resolve")}…`);

    // Activating file name opens the file.
    nameBtn?.click();
    await Promise.resolve();
    expect(openedFiles).toEqual([firstConflict.originalPath]);

    // Activating dismiss hides the conflict copy.
    dismissBtn?.click();
    expect(controller.hideConflict).toHaveBeenCalledWith(firstConflict.copyPath);
  });

  it("shows loading text, disables the Resolve button, and prevents duplicate preview modals while loading", async () => {
    const pending = Promise.withResolvers<ConflictPreview>();
    const { view, controller, preview } = createDomView({
      previewConflict: vi.fn(() => pending.promise),
    });
    await view.onOpen();

    const resolveButtons = () =>
      Array.from(
        view.contentEl.querySelectorAll<HTMLButtonElement>("button.synch-conflict-action"),
      );

    resolveButtons()[0]?.click();
    expect(controller.previewConflict).toHaveBeenCalledTimes(1);
    expect(resolveButtons()[0]?.disabled).toBe(true);
    expect(resolveButtons()[0]?.textContent).toBe(t("preview.loading"));
    expect(resolveButtons()[1]?.textContent).toBe(`${t("conflict.resolve")}…`);

    // Triggering a second preview while in flight is ignored.
    resolveButtons()[0]?.click();
    resolveButtons()[1]?.click();
    expect(controller.previewConflict).toHaveBeenCalledTimes(1);

    pending.resolve(preview);
    await Promise.resolve();
    await Promise.resolve();

    expect(openedModals).toHaveLength(1);
    expect(resolveButtons()[0]?.disabled).toBe(false);
    expect(resolveButtons()[0]?.textContent).toBe(`${t("conflict.resolve")}…`);
  });

  it("re-enables the Resolve button and shows a notice if preview loading fails", async () => {
    const pending = Promise.withResolvers<ConflictPreview>();
    const { view } = createDomView({
      previewConflict: vi.fn(() => pending.promise),
    });
    await view.onOpen();

    const getFirstResolve = () =>
      view.contentEl.querySelector<HTMLButtonElement>("button.synch-conflict-action");

    getFirstResolve()?.click();
    expect(getFirstResolve()?.disabled).toBe(true);

    pending.reject(new Error("Disk busy"));
    await Promise.resolve();
    await Promise.resolve();

    expect(getFirstResolve()?.disabled).toBe(false);
    expect(getFirstResolve()?.textContent).toBe(`${t("conflict.resolve")}…`);
    expect(getNotices()).toContainEqual({
      message: t("conflict.resolveFailed", { message: "Disk busy" }),
      timeout: undefined,
    });
  });
});
