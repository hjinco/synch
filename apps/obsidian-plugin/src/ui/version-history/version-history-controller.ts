import { shouldSyncPath, type SyncFileRules } from "@synch/sync-runtime/rules";
import { t } from "../../i18n";
import { TFile, type Plugin, type WorkspaceLeaf } from "obsidian";

import type {
  SynchDeletedFileCursor,
  SynchDeletedFilesPage,
  SynchDeletedFile,
  SynchDeletedFilesPurgeResult,
  SynchDeletedFilesRestoreResult,
  SynchEntryVersion,
  SynchEntryVersionCursor,
  SynchVersionPreview,
} from "../contracts";
import {
  SYNCH_VERSION_HISTORY_VIEW_TYPE,
  SynchVersionHistoryView,
  type VersionHistoryViewController,
  type HistoryRequestSource,
  type VersionHistoryViewState,
} from "./version-history-view";
import type { DeletedEntryRef, EntryVersion, SyncHistory } from "@synch/sync-runtime";

export interface SynchVersionHistoryControllerDeps {
  plugin: Plugin;
  history: SyncHistory;
  getSyncFileRules: () => SyncFileRules;
  hasAuthenticatedSession: () => boolean;
  hasConnectedRemoteVault: () => boolean;
  isSyncEnabled: () => boolean;
  refreshUi: () => void;
}

export class SynchVersionHistoryController
  implements VersionHistoryViewController
{
  private readonly activeFileVersionsById = new Map<string, EntryVersion>();
  private storeAvailability: "checking" | "unavailable" | "ready" = "checking";
  private refreshOnStoreChange = false;

  constructor(private readonly deps: SynchVersionHistoryControllerDeps) {}

  updateStoreAvailability(status: "unavailable" | "ready"): void {
    // Startup can finish after a history pane has already loaded from the store.
    if (status === "unavailable" && this.storeAvailability !== "checking") return;
    this.storeAvailability = status;
    this.refreshWaitingViews();
  }

  refreshWaitingViews(): void {
    if (this.refreshOnStoreChange) {
      this.refreshOnStoreChange = false;
      this.refreshViews();
    }
  }

  async ensurePane(): Promise<void> {
    await this.getOrCreatePaneLeaf({ active: false, reveal: false });
  }

  async openPane(): Promise<void> {
    const leaf = await this.getOrCreatePaneLeaf({ active: true, reveal: true });
    await this.deps.plugin.app.workspace.revealLeaf(leaf);
    const view = leaf.view;
    if (view instanceof SynchVersionHistoryView) {
      await view.refreshIfNeeded(this.getActiveFilePath());
    }
  }

  private async getOrCreatePaneLeaf(options: {
    active: boolean;
    reveal: boolean;
  }): Promise<WorkspaceLeaf> {
    const leaves = this.deps.plugin.app.workspace.getLeavesOfType(
      SYNCH_VERSION_HISTORY_VIEW_TYPE,
    );
    const existingLeaf = leaves[0];
    if (existingLeaf) {
      for (const leaf of leaves.slice(1)) {
        leaf.detach();
      }
      return existingLeaf;
    }

    return await this.deps.plugin.app.workspace.ensureSideLeaf(
      SYNCH_VERSION_HISTORY_VIEW_TYPE,
      "right",
      {
        active: options.active,
        reveal: options.reveal,
        split: false,
      },
    );
  }

  async listActiveFileVersions(
    before: SynchEntryVersionCursor | null,
    limit: number,
    source: HistoryRequestSource = "automatic",
  ): Promise<VersionHistoryViewState> {
    if (this.storeAvailability === "checking") {
      this.refreshOnStoreChange = true;
      return { status: "waiting_for_store" };
    }
    if (
      this.storeAvailability === "unavailable" ||
      !this.deps.hasAuthenticatedSession() ||
      !this.deps.hasConnectedRemoteVault()
    ) {
      this.refreshOnStoreChange = true;
      return {
        status: "not_connected",
        message: "Connect and sign in before viewing version history.",
      };
    }

    if (source === "automatic" && !this.deps.isSyncEnabled()) {
      this.refreshOnStoreChange = true;
      return { status: "paused", message: t("sync.paused") };
    }
    this.refreshOnStoreChange = false;
    const file = this.deps.plugin.app.workspace.getActiveFile();
    if (!(file instanceof TFile)) {
      return {
        status: "no_active_file",
        message: "Open a synced file to view its history.",
      };
    }

    if (
      !shouldSyncPath(
        file.path,
        this.deps.getSyncFileRules(),
        this.deps.plugin.app.vault.configDir,
      )
    ) {
      return {
        status: "not_syncable",
        path: file.path,
        message: "This file is excluded from Synch.",
      };
    }

    const page = await this.deps.history.versions.list(file.path, { before, limit });
    if (!page) {
      return {
        status: "not_synced",
        path: file.path,
        message: "This file has not synced yet.",
      };
    }

    if (!before) {
      this.activeFileVersionsById.clear();
    }
    for (const version of page.versions) {
      this.activeFileVersionsById.set(version.versionId, version);
    }

    return {
      status: "ready",
      path: page.path,
      dirty: page.dirty,
      versions: page.versions.map(toSynchEntryVersion),
      hasMore: page.hasMore,
      nextBefore: page.nextBefore,
    };
  }

  private requireActiveVersion(versionId: string, action: "restoring" | "previewing") {
    const file = this.deps.plugin.app.workspace.getActiveFile();
    if (!(file instanceof TFile)) {
      throw new Error(`Open a synced file before ${action} version history.`);
    }
    const version = this.activeFileVersionsById.get(versionId);
    if (!version) {
      throw new Error(`Refresh version history before ${action} this version.`);
    }
    return { file, version };
  }

  async restoreActiveFileVersion(versionId: string): Promise<void> {
    const { file, version } = this.requireActiveVersion(versionId, "restoring");
    await this.deps.history.versions.restore(file.path, version);
    this.deps.refreshUi();
  }

  async previewActiveFileVersion(versionId: string): Promise<SynchVersionPreview> {
    const { file, version } = this.requireActiveVersion(versionId, "previewing");
    const preview = await this.deps.history.versions.preview(
      file.path,
      version,
    );
    if (preview.status !== "text") {
      return preview;
    }

    let currentText: string;
    try {
      currentText = await this.deps.plugin.app.vault.cachedRead(file);
    } catch {
      return preview;
    }

    return {
      ...preview,
      currentText,
    };
  }

  async listDeletedFiles(
    before: SynchDeletedFileCursor | null,
    limit: number,
  ): Promise<SynchDeletedFilesPage> {
    this.requireConnectionForDeletedFiles("viewing");

    const page = await this.deps.history.deleted.list({ before, limit });
    return {
      files: page.entries,
      hasMore: page.hasMore,
      nextBefore: page.nextBefore,
    };
  }

  async restoreDeletedFiles(
    files: SynchDeletedFile[],
  ): Promise<SynchDeletedFilesRestoreResult> {
    this.requireConnectionForDeletedFiles("restoring");

    const result = await this.deps.history.deleted.restore(
      files.map(deletedEntryTarget),
    );
    this.deps.refreshUi();
    return result;
  }

  async purgeDeletedFiles(
    files: SynchDeletedFile[],
  ): Promise<SynchDeletedFilesPurgeResult> {
    this.requireConnectionForDeletedFiles("purging");

    const result = await this.deps.history.deleted.purge(
      files.map(deletedEntryTarget),
    );
    this.deps.refreshUi();
    return result;
  }

  async previewDeletedFile(
    entryId: string,
    fallbackPath: string,
  ): Promise<SynchVersionPreview> {
    this.requireConnectionForDeletedFiles("previewing");

    return await this.deps.history.deleted.preview(entryId, fallbackPath);
  }

  private requireConnectionForDeletedFiles(action: "viewing" | "restoring" | "purging" | "previewing"): void {
    if (!this.deps.hasAuthenticatedSession() || !this.deps.hasConnectedRemoteVault()) {
      throw new Error(`Connect and sign in before ${action} deleted files.`);
    }
  }

  refreshLanguage(): void {
    for (const { view } of this.deps.plugin.app.workspace.getLeavesOfType(SYNCH_VERSION_HISTORY_VIEW_TYPE)) {
      if (view instanceof SynchVersionHistoryView) view.refreshLanguage();
    }
  }

  refreshViews(): void {
    for (const leaf of this.deps.plugin.app.workspace.getLeavesOfType(
      SYNCH_VERSION_HISTORY_VIEW_TYPE,
    )) {
      const view = leaf.view;
      if (!(view instanceof SynchVersionHistoryView)) {
        continue;
      }
      if (!view.containerEl.isShown()) {
        view.markRefreshPending();
        continue;
      }
      void view.refresh();
    }
  }

  refreshVisibleViewsIfNeeded(): void {
    const activeFilePath = this.getActiveFilePath();
    for (const leaf of this.deps.plugin.app.workspace.getLeavesOfType(
      SYNCH_VERSION_HISTORY_VIEW_TYPE,
    )) {
      const view = leaf.view;
      if (view instanceof SynchVersionHistoryView) {
        void view.refreshIfNeeded(activeFilePath);
      }
    }
  }

  private getActiveFilePath(): string | null {
    const file = this.deps.plugin.app.workspace.getActiveFile();
    return file instanceof TFile ? file.path : null;
  }
}

function toSynchEntryVersion(version: EntryVersion): SynchEntryVersion {
  const encryptedSizeBytes =
    version.op === "upsert" &&
    version.contentRef?.rootKind !== "manifest" &&
    typeof version.rootCipherBytes === "number"
      ? version.rootCipherBytes
      : undefined;

  return {
    versionId: version.versionId,
    op: version.op,
    reason: version.reason,
    capturedAt: version.capturedAt,
    ...(encryptedSizeBytes !== undefined ? { encryptedSizeBytes } : {}),
  };
}

function deletedEntryTarget({ entryId, revision }: SynchDeletedFile): DeletedEntryRef {
  return { entryId, revision };
}
