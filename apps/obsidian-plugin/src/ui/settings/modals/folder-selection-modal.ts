import { App, Modal, Setting, setIcon, type ToggleComponent } from "obsidian";

import { t } from "../../../i18n";

export function findCoveringParent(
  folder: string,
  sortedSelected: readonly string[],
): string | null {
  for (const candidate of sortedSelected) {
    if (folder !== candidate && folder.startsWith(`${candidate}/`)) {
      return candidate;
    }
  }
  return null;
}

export interface FolderTreeNode {
  path: string;
  depth: number;
  parentPath: string | null;
  children: FolderTreeNode[];
}

export function buildFolderTree(availableFolders: readonly string[]): FolderTreeNode[] {
  const unique = [...new Set(availableFolders)].sort((left, right) =>
    left.localeCompare(right),
  );
  const byPath = new Map<string, FolderTreeNode>();
  const roots: FolderTreeNode[] = [];

  for (const path of unique) {
    let parentPath: string | null = null;
    let slashIndex = path.lastIndexOf("/");
    while (slashIndex > 0) {
      const candidate = path.slice(0, slashIndex);
      if (byPath.has(candidate)) {
        parentPath = candidate;
        break;
      }
      slashIndex = candidate.lastIndexOf("/");
    }

    const parent = parentPath ? byPath.get(parentPath) ?? null : null;
    const node: FolderTreeNode = {
      path,
      depth: parent ? parent.depth + 1 : 0,
      parentPath,
      children: [],
    };
    byPath.set(path, node);
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  return roots;
}

interface FolderSelectionModalLabels {
  header: string;
  selectHint: string;
  availableEmpty: string;
  inherited: (parent: string) => string;
}

interface FolderRowView {
  node: FolderTreeNode;
  rowEl: HTMLElement;
  setting: Setting;
  toggle: ToggleComponent;
  chevronBtn: HTMLElement | null;
}

const DEFAULT_EXPANDED_THRESHOLD = 30;

class FolderSelectionModal extends Modal {
  private readonly selectedFolders: Set<string>;
  private readonly expandedFolders = new Set<string>();
  private readonly rows = new Map<string, FolderRowView>();
  private readonly parentByPath = new Map<string, string | null>();
  private searchQuery = "";
  private emptySearchEl: HTMLElement | null = null;
  private syncingToggles = false;

  constructor(
    app: App,
    private readonly options: {
      availableFolders: string[];
      initialSelection: string[];
      onSubmit: (paths: string[]) => Promise<void>;
      labels: FolderSelectionModalLabels;
    },
  ) {
    super(app);
    this.selectedFolders = new Set(options.initialSelection);
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    this.rows.clear();
    this.parentByPath.clear();
    this.expandedFolders.clear();
    this.modalEl?.addClass("synch-folder-selection-modal");

    new Setting(contentEl).setName(this.options.labels.header).setHeading();
    contentEl.createEl("p", {
      text: this.options.labels.selectHint,
      cls: "synch-modal-hint",
    });

    if (this.options.availableFolders.length === 0) {
      contentEl.createEl("p", {
        text: this.options.labels.availableEmpty,
      });
    } else {
      const roots = buildFolderTree(this.options.availableFolders);
      const expandAllByDefault =
        this.options.availableFolders.length <= DEFAULT_EXPANDED_THRESHOLD;
      this.initializeExpandedState(roots, expandAllByDefault);

      const searchSetting = new Setting(contentEl)
        .addText((text) => {
          text
            .setPlaceholder(t("excluded.searchPlaceholder"))
            .setValue(this.searchQuery)
            .onChange((value) => {
              this.handleSearch(value);
            });
          text.inputEl.type = "search";
          text.inputEl.setAttribute("aria-label", t("excluded.searchPlaceholder"));
          text.inputEl.classList.add("synch-folder-search-input");
        });
      searchSetting.settingEl.addClass("synch-folder-search-setting");
      const searchIcon = searchSetting.settingEl.createSpan({
        cls: "synch-folder-search-icon",
      });
      searchIcon.setAttribute("aria-hidden", "true");
      setIcon(searchIcon, "search");

      const treeEl = contentEl.createDiv({ cls: "synch-folder-tree" });
      this.renderNodes(treeEl, roots);

      this.emptySearchEl = treeEl.createEl("p", {
        text: t("excluded.noMatches"),
        cls: "synch-folder-empty-search",
      });
      this.emptySearchEl.addClass("is-hidden");

      this.syncSelectionState();
      this.syncVisibility();
    }

    const actionsSetting = new Setting(contentEl)
      .addButton((button) =>
        button.setButtonText(t("cancel")).onClick(() => {
          this.close();
        }),
      )
      .addButton((button) =>
        button.setButtonText(t("done")).setCta().onClick(() => {
          void this.options.onSubmit(
            [...this.selectedFolders].sort((a, b) => a.localeCompare(b)),
          );
          this.close();
        }),
      );
    actionsSetting.settingEl.addClass("synch-modal-actions");
  }

  private initializeExpandedState(
    nodes: readonly FolderTreeNode[],
    expandAll: boolean,
  ): void {
    const visit = (node: FolderTreeNode): boolean => {
      this.parentByPath.set(node.path, node.parentPath);
      let hasSelectedDescendant = false;
      for (const child of node.children) {
        if (visit(child) || this.selectedFolders.has(child.path)) {
          hasSelectedDescendant = true;
        }
      }
      if (node.children.length > 0 && (expandAll || hasSelectedDescendant || this.selectedFolders.has(node.path))) {
        this.expandedFolders.add(node.path);
      }
      return hasSelectedDescendant || this.selectedFolders.has(node.path);
    };

    for (const root of nodes) {
      visit(root);
    }
  }

  private renderNodes(container: HTMLElement, nodes: readonly FolderTreeNode[]): void {
    for (const node of nodes) {
      const rowEl = container.createDiv({ cls: "synch-folder-row" });
      rowEl.setAttribute("data-folder-path", node.path);
      rowEl.setAttribute("data-depth", String(node.depth));
      if (node.depth > 0) {
        rowEl.addClass("is-nested");
        const clampedDepth = Math.min(node.depth, 6);
        rowEl.addClass(`synch-folder-depth-${clampedDepth}`);
      }

      let chevronBtn: HTMLElement | null = null;
      const prefixEl = rowEl.createDiv({ cls: "synch-folder-prefix" });
      if (node.children.length > 0) {
        chevronBtn = prefixEl.createEl("button", {
          cls: "synch-folder-chevron",
          attr: {
            type: "button",
            "aria-label": node.path,
            "aria-expanded": String(this.expandedFolders.has(node.path)),
          },
        });
        setIcon(
          chevronBtn,
          this.expandedFolders.has(node.path) ? "chevron-down" : "chevron-right",
        );
        chevronBtn.addEventListener("click", () => {
          this.toggleExpanded(node.path);
        });
      } else {
        prefixEl.createSpan({ cls: "synch-folder-chevron-spacer" });
      }

      const folderIcon = prefixEl.createSpan({ cls: "synch-folder-icon" });
      folderIcon.setAttribute("aria-hidden", "true");
      setIcon(folderIcon, "folder");

      let rowToggle!: ToggleComponent;
      const setting = new Setting(rowEl)
        .setName(node.path)
        .addToggle((toggle) => {
          rowToggle = toggle;
          toggle.onChange((value) => {
            if (this.syncingToggles) {
              return;
            }
            this.handleToggle(node.path, value);
          });
        });
      setting.settingEl.addClass("synch-folder-row-setting");

      this.rows.set(node.path, {
        node,
        rowEl,
        setting,
        toggle: rowToggle,
        chevronBtn,
      });

      if (node.children.length > 0) {
        this.renderNodes(container, node.children);
      }
    }
  }

  private handleToggle(folder: string, value: boolean): void {
    if (value) {
      this.selectedFolders.add(folder);
      const prefix = `${folder}/`;
      for (const candidate of this.selectedFolders) {
        if (candidate !== folder && candidate.startsWith(prefix)) {
          this.selectedFolders.delete(candidate);
        }
      }
    } else {
      this.selectedFolders.delete(folder);
    }
    this.syncSelectionState();
  }

  private handleSearch(query: string): void {
    this.searchQuery = query;
    this.syncVisibility();
  }

  private toggleExpanded(folder: string): void {
    if (this.expandedFolders.has(folder)) {
      this.expandedFolders.delete(folder);
    } else {
      this.expandedFolders.add(folder);
    }
    this.syncVisibility();
  }

  private syncSelectionState(): void {
    const sortedSelected = [...this.selectedFolders].sort(
      (left, right) => left.length - right.length,
    );
    this.syncingToggles = true;
    try {
      for (const [folder, row] of this.rows) {
        const inheritedFrom = findCoveringParent(folder, sortedSelected);
        const isInherited = inheritedFrom !== null;
        const isOn = isInherited || this.selectedFolders.has(folder);

        row.toggle.setValue(isOn);
        row.toggle.setDisabled(isInherited);
        row.setting.setDesc(
          isInherited ? this.options.labels.inherited(inheritedFrom) : "",
        );
        if (isInherited) {
          row.rowEl.addClass("is-inherited");
        } else {
          row.rowEl.removeClass("is-inherited");
        }
      }
    } finally {
      this.syncingToggles = false;
    }
  }

  private syncVisibility(): void {
    const normalizedQuery = this.searchQuery.trim().toLowerCase();
    const isFiltering = normalizedQuery.length > 0;

    let visibleMatches: Set<string> | null = null;
    if (isFiltering) {
      visibleMatches = new Set<string>();
      for (const path of this.rows.keys()) {
        if (path.toLowerCase().includes(normalizedQuery)) {
          visibleMatches.add(path);
          let ancestor = this.parentByPath.get(path) ?? null;
          while (ancestor !== null) {
            visibleMatches.add(ancestor);
            ancestor = this.parentByPath.get(ancestor) ?? null;
          }
        }
      }
    }

    let visibleCount = 0;
    for (const [path, row] of this.rows) {
      let visible: boolean;
      if (visibleMatches !== null) {
        visible = visibleMatches.has(path);
      } else {
        visible = true;
        let ancestor = row.node.parentPath;
        while (ancestor !== null) {
          if (!this.expandedFolders.has(ancestor)) {
            visible = false;
            break;
          }
          ancestor = this.parentByPath.get(ancestor) ?? null;
        }
      }

      if (visible) {
        row.rowEl.removeClass("is-hidden");
        visibleCount += 1;
      } else {
        row.rowEl.addClass("is-hidden");
      }

      if (row.chevronBtn) {
        const expanded = isFiltering || this.expandedFolders.has(path);
        row.chevronBtn.setAttribute("aria-expanded", String(expanded));
        setIcon(row.chevronBtn, expanded ? "chevron-down" : "chevron-right");
      }
    }

    if (this.emptySearchEl) {
      if (isFiltering && visibleCount === 0) {
        this.emptySearchEl.removeClass("is-hidden");
      } else {
        this.emptySearchEl.addClass("is-hidden");
      }
    }
  }
}

export class ExcludedFoldersModal extends FolderSelectionModal {
  constructor(
    app: App,
    options: {
      availableFolders: string[];
      initialSelection: string[];
      onSubmit: (paths: string[]) => Promise<void>;
    },
  ) {
    super(app, {
      ...options,
      labels: {
        header: t("excluded.header"),
        selectHint: t("excluded.selectHint"),
        availableEmpty: t("excluded.availableEmpty"),
        inherited: (parent) => t("excluded.inherited", { parent }),
      },
    });
  }
}

export class IncludedHiddenFoldersModal extends FolderSelectionModal {
  constructor(
    app: App,
    options: {
      availableFolders: string[];
      initialSelection: string[];
      onSubmit: (paths: string[]) => Promise<void>;
    },
  ) {
    super(app, {
      ...options,
      labels: {
        header: t("hiddenFolders.header"),
        selectHint: t("hiddenFolders.selectHint"),
        availableEmpty: t("hiddenFolders.availableEmpty"),
        inherited: (parent) => t("hiddenFolders.inherited", { parent }),
      },
    });
  }
}
