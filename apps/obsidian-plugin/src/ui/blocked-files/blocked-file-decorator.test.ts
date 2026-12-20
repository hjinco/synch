/** @jest-environment jsdom */
import { describe, expect, it } from "bun:test";
import type { Plugin } from "obsidian";
import { t } from "../../i18n";

import { decorateFileExplorerElement, SynchBlockedFileDecorator } from "./blocked-file-decorator";

const incompatibleFile = { path: "bad:name.md", reason: "incompatible_path" as const };
const blocked = new Set([incompatibleFile.path]);

describe("Synch incompatible path decorator", () => {
  it("adds an icon and tooltip to matching file explorer rows", () => {
    const root = createFileExplorerRoot(["bad:name.md", "normal.md"]);

    decorateFileExplorerElement(root, blocked);

    const incompatible = root.querySelector('[data-path="bad:name.md"]');
    const normal = root.querySelector('[data-path="normal.md"]');
    expect(incompatible?.classList.contains("synch-blocked-file")).toBe(true);
    expect(normal?.classList.contains("synch-blocked-file")).toBe(false);
    const icon = incompatible?.children[0];
    expect(icon?.classList.contains("synch-blocked-file-icon")).toBe(true);
    expect(icon?.getAttribute("data-icon")).toBe("triangle-alert");
    expect(icon?.getAttribute("data-tooltip")).toBe(t("sync.incompatiblePathBlocked"));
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
