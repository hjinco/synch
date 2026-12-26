/** @jest-environment jsdom */
import { expect, it, vi } from "bun:test";
import { t } from "../../i18n";
import {
  createMockPlugin, getNotices, resetObsidianMocks, TextFileView, TFile, WorkspaceLeaf,
} from "../../test-stubs/obsidian";
import { SynchConflictController } from "./conflict-controller";
import { registerConflictFileActions } from "./conflict-file-actions";

it("guards unsaved edits and follows renames, original deletion, and plugin unload", async () => {
  resetObsidianMocks();
  const plugin = createMockPlugin();
  const copy = new TFile("Note.sync-conflict-20260424-001419.md");
  const original = new TFile("Note.md");
  const files = new Set([copy, original]);
  const container = createEl("div");
  const view = Object.assign(new TextFileView(new WorkspaceLeaf()), {
    file: copy,
    containerEl: container,
    contentEl: container.createDiv(),
    leaf: { getRoot: () => ({}) },
    getViewData: () => "unsaved",
  });
  const handlers = new Map<string, (file?: TFile, oldPath?: string) => void>();
  const on = (name: string, handler: () => void) => handlers.set(name, handler);
  const unload = vi.fn();
  plugin.register = unload;
  const getFileByPath = (path: string) => [...files].find(file => file.path === path) ?? null;
  const readBinary = vi.fn();
  Object.assign(plugin.app, {
    workspace: { on, iterateAllLeaves: (visit: (leaf: unknown) => void) => visit({ view }) },
    vault: { on, getFileByPath, getAbstractFileByPath: getFileByPath, readBinary },
  });
  registerConflictFileActions(plugin, new SynchConflictController({ plugin }));
  const action = () => container.querySelector<HTMLButtonElement>(".synch-conflict-banner .mod-cta");
  handlers.get("layout-change")!();
  expect(container.querySelectorAll(".synch-conflict-banner")).toHaveLength(1);
  action()!.click();
  await Promise.resolve();
  expect(readBinary).not.toHaveBeenCalled();
  expect(getNotices().at(-1)?.message).toContain(t("conflict.unsaved"));

  files.delete(original);
  handlers.get("delete")!(original);
  expect(action()?.textContent).toBe(t("conflict.restoreOriginal"));
  const path = copy.path;
  copy.path = "Plain.md";
  handlers.get("rename")!(copy, path);
  expect(action()).toBeNull();
  copy.path = path;
  handlers.get("rename")!(copy, "Plain.md");
  expect(action()).not.toBeNull();
  unload.mock.calls[0][0]();
  expect(action()).toBeNull();
});
