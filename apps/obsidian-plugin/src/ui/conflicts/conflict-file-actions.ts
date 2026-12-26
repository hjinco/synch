import { getConflictOriginalPath } from "@synch/sync-runtime/rules";
import { FileView, TextFileView, TFile, setIcon, type Plugin, type TAbstractFile } from "obsidian";
import { t } from "../../i18n";
import { createNativeButton } from "../native-button";
import { openConflictComparison } from "./conflict-comparison";
import type { ConflictViewController } from "./conflict-view";

interface Banner {
  element: HTMLElement;
  copy: TFile;
  copyPath: string;
  original: TFile | null;
  originalPath: string;
}

function originalFor(file: TFile): string | null {
  if (file.path.split("/").some((part) => part.startsWith("."))) return null;
  return getConflictOriginalPath(file.path);
}

export function registerConflictFileActions(plugin: Plugin, controller: ConflictViewController): void {
  const { app } = plugin;
  const { workspace, vault } = app;
  const banners = new Map<FileView, Banner>();
  let stopped = false;
  let loading = false;

  async function compare(copy: TFile, originalPath: string) {
    if (loading || stopped || originalFor(copy) !== originalPath ||
      vault.getFileByPath(copy.path) !== copy) return;
    const copyPath = copy.path;

    // A pending editor save is invisible to the on-disk snapshot checks.
    function checkEditors() {
      workspace.iterateAllLeaves(({ view }) => {
        if (view instanceof TextFileView && view.file &&
          (view.file.path === originalPath || view.file.path === copyPath) &&
          view.getViewData() !== view.data) {
          throw new Error(t("conflict.unsaved"));
        }
      });
    }

    loading = true;
    try {
      await openConflictComparison(app, controller, { copyPath, originalPath }, {
        active: () => !stopped,
        checkEditors,
      });
    } finally {
      loading = false;
    }
  }

  function render(view: FileView, copy: TFile, originalPath: string) {
    const original = vault.getFileByPath(originalPath);
    const existing = banners.get(view);
    if (existing && existing.copy === copy && existing.copyPath === copy.path &&
      existing.original === original && existing.element.parentElement === view.contentEl.parentElement) return;
    existing?.element.remove();
    const element = view.containerEl.createDiv({ cls: "synch-conflict-banner" });
    view.contentEl.before(element);
    const info = element.createDiv({ cls: "synch-conflict-banner-info" });
    const icon = info.createSpan();
    icon.setAttribute("aria-hidden", "true");
    setIcon(icon, "git-merge");
    const details = info.createDiv();
    details.createEl("strong", { text: t("conflict.banner") });
    details.createDiv({ text: t("conflict.originalPath", { path: originalPath }) });
    if (!original) details.createDiv({ text: t("conflict.originalMissing") });

    const actions = element.createDiv({ cls: "synch-conflict-banner-actions" });
    if (original) {
      const label = t("conflict.openOriginal");
      createNativeButton(actions, {
        text: label,
        ariaLabel: label,
        onClick: () => {
          if (vault.getFileByPath(originalPath) === original) void view.leaf.openFile(original);
        },
      });
    }
    const label = original ? t("conflict.compare") : t("conflict.restoreOriginal");
    createNativeButton(actions, {
      text: label,
      ariaLabel: label,
      cls: "mod-cta",
      onClick: () => { void compare(copy, originalPath); },
    });
    banners.set(view, { element, copy, original, copyPath: copy.path, originalPath });
  }

  function refresh() {
    const stale = new Set(banners.keys());
    workspace.iterateAllLeaves(({ view }) => {
      if (!(view instanceof FileView) || !view.file) return;
      // Outline and backlinks also follow the active file as FileViews.
      const root = view.leaf.getRoot();
      if (root === workspace.leftSplit || root === workspace.rightSplit) return;
      const path = originalFor(view.file);
      if (!path || vault.getFileByPath(view.file.path) !== view.file) return;
      stale.delete(view);
      render(view, view.file, path);
    });
    for (const view of stale) {
      banners.get(view)?.element.remove();
      banners.delete(view);
    }
  }

  plugin.registerEvent(workspace.on("file-menu", (menu, file) => {
    if (!(file instanceof TFile)) return;
    const originalPath = originalFor(file);
    if (!originalPath) return;
    menu.addItem((item) => item
      .setTitle(vault.getFileByPath(originalPath) ? t("conflict.compare") : t("conflict.restoreOriginal"))
      .setIcon("git-merge")
      .onClick(() => { void compare(file, originalPath); }));
  }));
  plugin.registerEvent(workspace.on("file-open", refresh));
  plugin.registerEvent(workspace.on("layout-change", refresh));

  function refreshIfRelevant(file: TAbstractFile, oldPath?: string) {
    for (const banner of banners.values()) {
      if (file === banner.copy || file === banner.original || file.path === banner.originalPath) {
        refresh();
        return;
      }
    }
    if (oldPath && (!(file instanceof TFile) || originalFor(file))) refresh();
  }
  plugin.registerEvent(vault.on("create", refreshIfRelevant));
  plugin.registerEvent(vault.on("delete", refreshIfRelevant));
  plugin.registerEvent(vault.on("rename", refreshIfRelevant));
  plugin.register(() => {
    stopped = true;
    for (const banner of banners.values()) banner.element.remove();
    banners.clear();
  });
  refresh();
}
