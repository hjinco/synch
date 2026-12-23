/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { Plugin } from "obsidian";
import { t } from "../../i18n";
import { getNotices, resetObsidianMocks } from "../../test-stubs/obsidian";

import { decorateFileExplorerElement, SynchBlockedFileDecorator } from "./blocked-file-decorator";

const incompatibleFile = { path: "bad:name.md", reason: "incompatible_path" as const };
const blocked = new Set([incompatibleFile.path]);

describe("Synch incompatible path decorator", () => {
  beforeEach(resetObsidianMocks);

  it("adds an accessible warning button and tooltip to matching file explorer rows", () => {
    const root = createFileExplorerRoot(["bad:name.md", "normal.md"]);

    decorateFileExplorerElement(root, blocked);

    const incompatible = root.querySelector('[data-path="bad:name.md"]');
    const normal = root.querySelector('[data-path="normal.md"]');
    expect(incompatible?.classList.contains("synch-blocked-file")).toBe(true);
    expect(normal?.classList.contains("synch-blocked-file")).toBe(false);

    const button = incompatible?.children[0];
    expect(button?.tagName).toBe("BUTTON");
    expect(button?.getAttribute("type")).toBe("button");
    expect(button?.classList.contains("synch-blocked-file-icon")).toBe(true);
    expect(button?.getAttribute("aria-hidden")).toBeNull();
    expect(button?.getAttribute("aria-label")).toBe(t("sync.incompatiblePathBlocked"));
    expect(button?.getAttribute("data-tooltip")).toBe(t("sync.incompatiblePathBlocked"));
    expect(button?.getAttribute("data-tooltip-placement")).toBe("right");

    const glyph = button?.firstElementChild;
    expect(glyph?.getAttribute("aria-hidden")).toBe("true");
    expect(glyph?.getAttribute("data-icon")).toBe("triangle-alert");
  });

  it("announces the warning notice on click, Enter, and Space without triggering row navigation", () => {
    const root = createFileExplorerRoot(["bad:name.md"]);
    decorateFileExplorerElement(root, blocked);

    const row = root.querySelector('[data-path="bad:name.md"]');
    const button = row?.querySelector("button.synch-blocked-file-icon");
    const onRowClick = vi.fn();
    const onRowKeydown = vi.fn();
    row?.addEventListener("click", onRowClick);
    row?.addEventListener("keydown", onRowKeydown);

    button?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    button?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    button?.dispatchEvent(
      new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }),
    );

    expect(onRowClick).not.toHaveBeenCalled();
    expect(onRowKeydown).not.toHaveBeenCalled();
    expect(getNotices()).toEqual([
      { message: t("sync.incompatiblePathBlocked"), timeout: undefined },
      { message: t("sync.incompatiblePathBlocked"), timeout: undefined },
      { message: t("sync.incompatiblePathBlocked"), timeout: undefined },
    ]);
  });

  it("does not duplicate icons on repeated refresh", () => {
    const root = createFileExplorerRoot(["bad:name.md"]);

    decorateFileExplorerElement(root, blocked);
    decorateFileExplorerElement(root, blocked);

    expect(root.querySelector('[data-path="bad:name.md"]')?.children).toHaveLength(1);
  });

  it("removes icons and classes when a file is no longer blocked", () => {
    const root = createFileExplorerRoot(["bad:name.md"]);
    decorateFileExplorerElement(root, blocked);

    decorateFileExplorerElement(root, new Set());

    const incompatible = root.querySelector('[data-path="bad:name.md"]');
    expect(incompatible?.classList.contains("synch-blocked-file")).toBe(false);
    expect(incompatible?.children).toHaveLength(0);
  });

  it("removes icons and classes when the plugin unloads", async () => {
    const root = createFileExplorerRoot(["bad:name.md"]);
    const cleanupCallbacks: Array<() => void> = [];
    const decorator = new SynchBlockedFileDecorator(
      {
        app: {
          workspace: { on: () => ({}), getLeavesOfType: () => [{ view: { containerEl: root } }] },
        },
        register: (callback: () => void) => {
          cleanupCallbacks.push(callback);
        },
        registerEvent: () => {},
      } as unknown as Plugin,
      { listBlockedSyncFiles: async () => [incompatibleFile] },
    );
    decorator.initialize();
    await decorator.refresh();

    cleanupCallbacks.forEach((callback) => callback());

    const incompatible = root.querySelector('[data-path="bad:name.md"]');
    expect(incompatible?.classList.contains("synch-blocked-file")).toBe(false);
    expect(incompatible?.children).toHaveLength(0);
  });
});

function createFileExplorerRoot(paths: string[]) {
  const root = createEl("div");
  for (const path of paths) {
    root.createEl("div", { cls: "nav-file-title", attr: { "data-path": path } });
  }
  return root;
}
