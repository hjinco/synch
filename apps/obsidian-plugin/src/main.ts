import { initializeSyncRuntime } from "@synch/sync-runtime";
import {
  isPortableVaultPath,
  isReservedSyncPath,
  isSyncableVaultPath,
  normalizeVaultPath,
  validateGlobPattern,
  vaultPathAliasKey,
} from "@synch/sync-runtime/rules";
import {
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  type Menu,
  type SettingDefinitionItem,
  setIcon,
  TFile,
  TFolder,
  type TAbstractFile,
} from "obsidian";

import { t } from "./i18n";
import { registerSynchAccountCommands, registerSynchCommands } from "./ui/commands";
import { SynchBlockedFileDecorator } from "./ui/blocked-files/blocked-file-decorator";
import { SynchOpenFilePresence } from "./ui/presence/open-file-presence";
import { SynchMobileStatusIndicator } from "./ui/status/mobile-status-indicator";
import { SynchPluginController } from "./app/plugin-controller";
import { openSynchSettings, SynchStatusBar } from "./ui/status/status-bar";
import type { SynchUiEvent } from "./ui/ui-events";
import {
  SYNCH_VERSION_HISTORY_VIEW_TYPE,
  SynchVersionHistoryView,
} from "./ui/version-history/version-history-view";
import { SYNCH_CONFLICT_VIEW_TYPE, SynchConflictView } from "./ui/conflicts/conflict-view";
import { SynchSettingTab } from "./ui/settings/settings-tab";
import { findCoveringParent } from "./ui/settings/modals";

const QUIT_IN_FLIGHT_SYNC_GRACE_MS = 3_000;
function hasHiddenPathSegment(path: string): boolean {
  return path.split("/").some((segment) => segment.startsWith("."));
}

// The normal settings and diagnostic formatters both depend on WebAssembly.
class StartupFailureTab extends PluginSettingTab {
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [{ name: t("sync.label"), desc: t("sync.runtimeUnavailable") }];
  }
}

export default class SynchPlugin extends Plugin {
  private controller: SynchPluginController | null = null;
  private startupSyncNotice: Notice | null = null;
  private waitingForStartupTransfer = false;
  private blockedFileDecorator: SynchBlockedFileDecorator | null = null;
  private openFilePresence: SynchOpenFilePresence | null = null;
  private mobileStatusIndicator: SynchMobileStatusIndicator | null = null;
  private statusBar: SynchStatusBar | null = null;
  private settingsTab: SynchSettingTab | null = null;

  async onload(): Promise<void> {
    try {
      initializeSyncRuntime();
    } catch {
      this.addSettingTab(new StartupFailureTab(this.app, this));
      new Notice(t("sync.runtimeUnavailable"), 10_000);
      return;
    }

    const controller = new SynchPluginController({
      plugin: this,
      refreshUi: () => {
        this.refreshUi();
      },
      emitUiEvent: (event) => {
        this.handleUiEvent(event);
      },
    });
    this.controller = controller;

    // View types are app registrations and belong in the synchronous part of
    // `onload`, before the first `await`, so a leaf restored from the saved
    // workspace can resolve its view while local settings load.
    this.registerView(SYNCH_CONFLICT_VIEW_TYPE, (leaf) => new SynchConflictView(leaf, controller));
    this.registerView(
      SYNCH_VERSION_HISTORY_VIEW_TYPE,
      (leaf) => new SynchVersionHistoryView(leaf, controller),
    );

    const layoutReady = new Promise<void>((resolve) =>
      this.app.workspace.onLayoutReady(() => {
        if (this.controller === controller) controller.registerVaultEvents();
        resolve();
      }),
    );
    await controller.initialize(layoutReady);
    if (this.controller !== controller) return;

    // Record connectivity changes even while the layout and authentication are pending.
    this.registerDomEvent(window, "online", () => controller.queueAutoSyncResume());

    if (
      controller.isSyncEnabled() &&
      controller.hasConnectedRemoteVault() &&
      controller.getSyncState() !== "update_required"
    ) {
      this.startupSyncNotice = new Notice(t("sync.state.syncing"), 0);
      const spinner = this.startupSyncNotice.messageEl.createSpan({
        cls: "synch-sync-spinner",
        prepend: true,
      });
      spinner.setAttribute("aria-hidden", "true");
      setIcon(spinner, "loader-circle");
    }

    this.registerObsidianProtocolHandler("synch-device-login", () => {
      // The device authorization manager remains the source of truth and
      // receives the session through its existing polling loop. Opening this
      // URI brings Obsidian back to the foreground, opens Synch settings, and
      // refreshes the UI.
      openSynchSettings(this);
      this.refreshUi();
    });

    this.registerObsidianProtocolHandler("synch-setup", (params) => {
      openSynchSettings(this);
      void controller.openImportSetupUri(params);
    });

    if (Platform.isMobile) {
      this.mobileStatusIndicator = new SynchMobileStatusIndicator(this, controller);
      this.mobileStatusIndicator.initialize();
    } else {
      this.statusBar = new SynchStatusBar(this, controller);
      this.statusBar.initialize();
    }
    this.blockedFileDecorator = new SynchBlockedFileDecorator(this, controller);
    this.blockedFileDecorator.initialize();
    this.openFilePresence = new SynchOpenFilePresence(this, controller);
    this.openFilePresence.initialize();

    this.settingsTab = new SynchSettingTab(this.app, this, controller);
    this.addSettingTab(this.settingsTab);
    registerSynchCommands(this, controller);
    this.registerVersionHistoryMenus(controller);
    this.registerFileMenu(controller);
    this.registerQuitGrace(controller);

    this.refreshUi();

    void layoutReady.then(() => {
      if (this.controller !== controller) return;
      this.registerConflictViewEvents(controller);
      controller.refreshConflictCount();
      void this.startSync(controller);
      void controller.ensureVersionHistoryPane();
      void this.blockedFileDecorator?.refresh();
      void this.openFilePresence?.syncSession();
    });
  }

  onunload(): void {
    const controller = this.controller;
    this.controller = null;
    this.hideStartupSyncNotice();
    void controller?.stop();
  }

  private async startSync(controller: SynchPluginController): Promise<void> {
    try {
      if (!(await controller.waitForStartup())) return;
      registerSynchAccountCommands(this, controller);
      this.registerConnectivityEvents(controller);
      await controller.startInitialSync();
      // Realtime startup can return while the opening remote pull is still running.
      if (this.controller === controller && this.startupSyncNotice) {
        this.waitingForStartupTransfer = this.hasActiveStartupTransfer(controller);
      }
    } finally {
      if (this.controller === controller) {
        if (!this.waitingForStartupTransfer) this.hideStartupSyncNotice();
        controller.finishVersionHistoryStartup();
      }
    }
  }

  private hasActiveStartupTransfer(controller: SynchPluginController): boolean {
    const state = controller.getSyncState();
    return state === "syncing" || state === "reconciling";
  }

  private hideStartupSyncNotice(): void {
    this.startupSyncNotice?.hide();
    this.startupSyncNotice = null;
    this.waitingForStartupTransfer = false;
  }

  private registerVersionHistoryMenus(controller: SynchPluginController): void {
    const addMenuItem = (menu: Menu, file: TAbstractFile | null | undefined) => {
      if (!(file instanceof TFile)) {
        return;
      }
      menu.addItem((item) =>
        item
          .setTitle(t("version.viewHistory"))
          .setIcon("history")
          .onClick(() => {
            void this.openVersionHistoryForFile(controller, file);
          }),
      );
    };

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        addMenuItem(menu, file);
      }),
    );
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu, _editor, info) => {
        addMenuItem(menu, info.file);
      }),
    );
  }

  private registerFileMenu(controller: SynchPluginController): void {
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        const configDir = this.app.vault.configDir;
        const normalizedPath = normalizeVaultPath(file.path);
        if (
          normalizedPath !== file.path ||
          !isPortableVaultPath(normalizedPath) ||
          isReservedSyncPath(vaultPathAliasKey(normalizedPath), vaultPathAliasKey(configDir))
        ) {
          return;
        }

        const fileRules = controller.getSyncFileRules();

        if (file instanceof TFolder) {
          if (hasHiddenPathSegment(normalizedPath)) {
            return;
          }
          const isDirectlyExcluded = fileRules.excludedFolders.includes(normalizedPath);
          if (
            !isDirectlyExcluded &&
            findCoveringParent(normalizedPath, fileRules.excludedFolders) !== null
          ) {
            return;
          }
          menu.addItem((item) => {
            item
              .setTitle(isDirectlyExcluded ? t("fileMenu.include") : t("fileMenu.exclude"))
              .setIcon(isDirectlyExcluded ? "check-circle" : "eye-off")
              .onClick(async () => {
                const current = controller.getSyncFileRules().excludedFolders;
                const next = isDirectlyExcluded
                  ? current.filter((folder) => folder !== normalizedPath)
                  : [...current, normalizedPath];
                await controller.updateExcludedFolders(next);
                new Notice(
                  isDirectlyExcluded
                    ? t("fileMenu.includedNotice", { path: normalizedPath })
                    : t("fileMenu.excludedNotice", { path: normalizedPath }),
                );
                this.refreshUi();
              });
          });
          return;
        }

        if (file instanceof TFile) {
          const pattern = normalizedPath.includes("/") ? normalizedPath : `/${normalizedPath}`;
          if (validateGlobPattern(pattern) !== null) return;
          const isExcluded = fileRules.excludedPatterns.includes(pattern);
          const otherPatterns = fileRules.excludedPatterns.filter((value) => value !== pattern);
          // Removing this one rule must actually make the file eligible.
          if (
            !isSyncableVaultPath(
              normalizedPath,
              { ...fileRules, excludedPatterns: otherPatterns },
              configDir,
            )
          )
            return;
          menu.addItem((item) => {
            item
              .setTitle(isExcluded ? t("fileMenu.include") : t("fileMenu.exclude"))
              .setIcon(isExcluded ? "check-circle" : "eye-off")
              .onClick(async () => {
                const current = controller.getSyncFileRules().excludedPatterns;
                const next = isExcluded
                  ? current.filter((value) => value !== pattern)
                  : [...new Set([...current, pattern])];
                await controller.updateExcludedPatterns(next);
                new Notice(
                  isExcluded
                    ? t("fileMenu.includedNotice", { path: normalizedPath })
                    : t("fileMenu.excludedNotice", { path: normalizedPath }),
                );
                this.refreshUi();
              });
          });
        }
      }),
    );
  }

  private async openVersionHistoryForFile(
    controller: SynchPluginController,
    file: TFile,
  ): Promise<void> {
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile?.path !== file.path) {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
    await controller.openVersionHistoryPane();
  }

  private registerQuitGrace(controller: SynchPluginController): void {
    if (!Platform.isDesktop) {
      return;
    }

    this.registerEvent(
      this.app.workspace.on("quit", (tasks) => {
        controller.queueQuitInFlightSyncWait(tasks, QUIT_IN_FLIGHT_SYNC_GRACE_MS);
      }),
    );
  }

  private registerConnectivityEvents(controller: SynchPluginController): void {
    const resume = () => {
      controller.queueAutoSyncResume();
    };

    this.registerDomEvent(window, "focus", resume);
    this.registerDomEvent(activeDocument, "visibilitychange", () => {
      if (activeDocument.visibilityState === "visible") {
        resume();
      }
    });
    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        controller.refreshVersionHistoryViews();
      }),
    );
    const refreshVisibleVersionHistory = () => {
      controller.refreshVisibleVersionHistoryViews();
    };
    this.registerEvent(this.app.workspace.on("active-leaf-change", refreshVisibleVersionHistory));
    this.registerEvent(this.app.workspace.on("layout-change", refreshVisibleVersionHistory));
  }

  /**
   * Conflicts are discovered by looking at the vault, so the list has to follow
   * vault changes rather than sync events: a conflict copy can appear (or be
   * resolved) while the pane is open.
   *
   * Called from `onLayoutReady` because Obsidian fires `create` for every file
   * while it builds the vault index at startup; listening earlier would rescan
   * the vault once per file.
   */
  private registerConflictViewEvents(controller: SynchPluginController): void {
    const refresh = (file: TAbstractFile, oldPath?: string) => {
      controller.refreshConflictViews(
        file instanceof TFile ? [file.path, ...(oldPath ? [oldPath] : [])] : undefined,
      );
    };
    this.registerEvent(this.app.vault.on("create", refresh));
    this.registerEvent(this.app.vault.on("delete", refresh));
    this.registerEvent(this.app.vault.on("rename", refresh));
    this.registerEvent(this.app.vault.on("modify", refresh));
  }

  private refreshUi(): void {
    if (this.startupSyncNotice) {
      const state = this.controller?.getSyncState();
      if (state === "update_required" || state === "paused") this.hideStartupSyncNotice();
    }
    this.settingsTab?.refresh();
    this.refreshStatusIndicators();
  }

  private refreshStatusIndicators(): void {
    this.mobileStatusIndicator?.refresh();
    this.statusBar?.refresh();
  }

  private handleUiEvent(event: SynchUiEvent): void {
    this.settingsTab?.handleUiEvent(event);
    if (
      event.type === "sync-status-changed" ||
      event.type === "storage-status-changed" ||
      event.type === "conflict-count-changed"
    ) {
      this.refreshStatusIndicators();
    }
    if (event.type === "blocked-file-changed") {
      this.blockedFileDecorator?.queueRefresh();
    }
    if (event.type === "sync-status-changed") {
      if (
        this.waitingForStartupTransfer &&
        this.controller &&
        !this.hasActiveStartupTransfer(this.controller)
      ) {
        this.hideStartupSyncNotice();
      }
      void this.openFilePresence?.syncSession();
    }
  }
}
