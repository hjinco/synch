// @vitest-environment jsdom
import { createObsidianElement } from "../../test-support/obsidian-dom";
import { describe, expect, it } from "vitest";
import type { Plugin } from "obsidian";
import { t } from "../../i18n";

import {
  decorateFileExplorerElement,
  SynchFileSizeBlockedDecorator,
  formatFileSizeBlockedTooltip,
} from "./file-size-blocked-decorator";

const largeFile = { path: "large.md", encryptedSizeBytes: 12_400_000, maxFileSizeBytes: 10_000_000 };
const blocked = new Map([[largeFile.path, largeFile]]);

describe("Synch file-size blocked decorator", () => {
  it("adds an icon and tooltip to matching file explorer rows", () => {
    const root = createFileExplorerRoot(["large.md", "normal.md"]);

    decorateFileExplorerElement(root, blocked);

    const large = root.querySelector('[data-path="large.md"]');
    const normal = root.querySelector('[data-path="normal.md"]');
    expect(large?.classList.contains("synch-file-size-blocked")).toBe(true);
    expect(normal?.classList.contains("synch-file-size-blocked")).toBe(false);
    const icon = large?.children[0];
    expect(icon?.classList.contains("synch-file-size-blocked-icon")).toBe(true);
    expect(icon?.getAttribute("data-icon")).toBe("triangle-alert");
    expect(icon?.getAttribute("data-tooltip")).toBe(formatFileSizeBlockedTooltip(largeFile));
  });

  it("does not duplicate icons on repeated refresh", () => {
    const root = createFileExplorerRoot(["large.md"]);

    decorateFileExplorerElement(root, blocked);
    decorateFileExplorerElement(root, blocked);

    expect(root.querySelector('[data-path="large.md"]')?.children).toHaveLength(1);
  });

  it("removes icons and classes when a file is no longer blocked", () => {
    const root = createFileExplorerRoot(["large.md"]);
    decorateFileExplorerElement(root, blocked);

    decorateFileExplorerElement(root, new Map());

    const large = root.querySelector('[data-path="large.md"]');
    expect(large?.classList.contains("synch-file-size-blocked")).toBe(false);
    expect(large?.children).toHaveLength(0);
  });

  it("removes icons and classes when the plugin unloads", async () => {
    const root = createFileExplorerRoot(["large.md"]);
    const cleanupCallbacks: Array<() => void> = [];
    const decorator = new SynchFileSizeBlockedDecorator(
      {
        app: { workspace: { on: () => ({}), getLeavesOfType: () => [{ view: { containerEl: root } }] } },
        register: (callback: () => void) => {
          cleanupCallbacks.push(callback);
        },
        registerEvent: () => {},
      } as unknown as Plugin,
      { listBlockedSyncFiles: async () => [largeFile] },
    );
    decorator.initialize();
    await decorator.refresh();

    cleanupCallbacks.forEach((callback) => callback());

    const large = root.querySelector('[data-path="large.md"]');
    expect(large?.classList.contains("synch-file-size-blocked")).toBe(false);
    expect(large?.children).toHaveLength(0);
  });

  it("formats unknown blocked sizes without throwing", () => {
    let tooltip = "";
    expect(() => {
      tooltip = formatFileSizeBlockedTooltip({
        path: "large.md",
        encryptedSizeBytes: null,
        maxFileSizeBytes: null,
      });
    }).not.toThrow();
    expect(tooltip.length).toBeGreaterThan(0);
  });

  it("explains when a file path is incompatible", () => {
    expect(formatFileSizeBlockedTooltip({
      path: "Notes/a:b.md",
      reason: "incompatible_path",
      encryptedSizeBytes: null,
      maxFileSizeBytes: null,
    })).toBe(t("sync.incompatiblePathBlocked"));
  });
});

function createFileExplorerRoot(paths: string[]) {
  const root = createObsidianElement("div");
  for (const path of paths) {
    root.createEl("div", { cls: "nav-file-title", attr: { "data-path": path } });
  }
  return root;
}
