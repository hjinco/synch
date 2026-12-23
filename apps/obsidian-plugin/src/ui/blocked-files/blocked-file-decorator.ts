import type { Plugin } from "obsidian";

import { t } from "../../i18n";
import type { SynchBlockedSyncFile } from "../contracts";
import { createBlockedFileWarningButton } from "./blocked-file-warning";

const FILE_EXPLORER_VIEW_TYPE = "file-explorer";
const FILE_TITLE_SELECTOR = ".nav-file-title[data-path]";
const BLOCKED_CLASS = "synch-blocked-file";
const ICON_CLASS = "synch-blocked-file-icon";

export interface SynchBlockedFileDecoratorState {
  listBlockedSyncFiles(): Promise<SynchBlockedSyncFile[]>;
}

export class SynchBlockedFileDecorator {
  private refreshTimer: number | null = null;
  private refreshRun = 0;
  private blockedFiles: SynchBlockedSyncFile[] = [];

  constructor(
    private readonly plugin: Plugin,
    private readonly state: SynchBlockedFileDecoratorState,
  ) {}

  initialize(): void {
    this.plugin.registerEvent(
      this.plugin.app.workspace.on("layout-change", () => {
        this.decorate(this.blockedFiles);
      }),
    );
    this.plugin.register(() => {
      if (this.refreshTimer) {
        window.clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
      }
      this.blockedFiles = [];
      this.decorate([]);
    });
  }

  queueRefresh(): void {
    if (this.refreshTimer) {
      window.clearTimeout(this.refreshTimer);
    }

    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      void this.refresh();
    }, 100);
  }

  async refresh(): Promise<void> {
    const run = this.refreshRun + 1;
    this.refreshRun = run;

    try {
      const blockedFiles = await this.state.listBlockedSyncFiles();
      if (run !== this.refreshRun) {
        return;
      }

      this.blockedFiles = blockedFiles;
      this.decorate(blockedFiles);
    } catch {
      if (run !== this.refreshRun) {
        return;
      }

      this.blockedFiles = [];
      this.decorate([]);
    }
  }

  private decorate(blockedFiles: SynchBlockedSyncFile[]): void {
    const blockedPaths = new Set(blockedFiles.map((file) => file.path));
    for (const leaf of this.plugin.app.workspace.getLeavesOfType(FILE_EXPLORER_VIEW_TYPE)) {
      decorateFileExplorerElement(leaf.view.containerEl, blockedPaths);
    }
  }
}

export function decorateFileExplorerElement(
  root: HTMLElement,
  blockedPaths: ReadonlySet<string>,
): void {
  for (const icon of queryHtmlElements(root, `.${ICON_CLASS}`)) {
    icon.remove();
  }
  for (const titleEl of queryHtmlElements(root, `.${BLOCKED_CLASS}`)) {
    titleEl.classList.remove(BLOCKED_CLASS);
  }

  for (const titleEl of queryHtmlElements(root, FILE_TITLE_SELECTOR)) {
    const path = titleEl.getAttribute("data-path");
    if (!path || !blockedPaths.has(path)) {
      continue;
    }

    titleEl.classList.add(BLOCKED_CLASS);
    createBlockedFileWarningButton(titleEl, {
      cls: ICON_CLASS,
      message: t("sync.incompatiblePathBlocked"),
      stopPropagation: true,
      tooltipOptions: {
        placement: "right",
      },
    });
  }
}

function queryHtmlElements(root: HTMLElement, selector: string): HTMLElement[] {
  const elements = root.querySelectorAll(selector) as unknown as NodeListOf<HTMLElement>;
  return Array.from(elements);
}
