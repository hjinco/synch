import { getConflictOriginalPath, isImagePath } from "@synch/sync-runtime/rules";
import { TextFileView, TFile, TFolder, type Plugin, type WorkspaceLeaf } from "obsidian";
import { toArrayBuffer } from "@synch/vault-crypto";

import {
  decodeConflictText,
  matchesConflictDigest,
  sameConflictBytes,
  type ConflictSnapshot,
  type ConflictPreview,
  type ConflictFileSnapshot,
} from "./conflict-preview";

import { t } from "../../i18n";
import type { SynchConflictFile } from "../contracts";
import {
  findConflictFiles,
  type ConflictAction,
  type ConflictVaultFile,
} from "./conflict-files";
import {
  SYNCH_CONFLICT_VIEW_TYPE,
  SynchConflictView,
  type ConflictViewController,
} from "./conflict-view";

/**
 * Automatic merge of a conflict copy into its original, or null when the two
 * cannot be merged.
 *
 * There is NO common ancestor available here. The sync store holds one (the
 * entry's base revision), but this UI deliberately does not read it: the copy is
 * just a vault file. Without an ancestor, a three-way merge cannot tell which
 * side made which change, and passing `original` as the base degenerates into
 * "take the copy" — `mergeText3(x, x, y)` is always clean and returns `y`.
 * Reporting that as a merge would silently replace the original with the copy
 * while telling the user their edits were combined.
 *
 * So this returns non-null only for the one case where combining is
 * unambiguous: the copy is the original plus appended lines, i.e. the original
 * is a clean prefix of the copy and every original line survives intact. That is
 * the common shape when a device adds to the end of a note, and it is safe
 * because nothing the original had is lost.
 */
function mergeSides(path: string, original: string | null, copy: string | null): string | null {
  return original !== null && copy !== null && !isImagePath(path) && copy.startsWith(original)
    ? copy
    : null;
}

export interface SynchConflictControllerDeps {
  plugin: Plugin;
  onConflictCountChange?: (count: number) => void;
}

const CONFLICT_COUNT_REFRESH_DEBOUNCE_MS = 100;

/**
 * Lists conflict copies and applies a resolution to the vault.
 *
 * Conflict copies are ordinary vault files. The vault watcher queues edits
 * and deletions made here through the same path as user changes.
 */
export class SynchConflictController implements ConflictViewController {
  /** Copies the user has hidden for this session, keyed by path. */
  private readonly hidden = new Set<string>();
  private conflictCount = 0;
  private trackedPaths = new Set<string>();
  private countRefreshTimer: number | null = null;

  constructor(private readonly deps: SynchConflictControllerDeps) {}

  getConflictCount(): number {
    return this.conflictCount;
  }

  refreshConflictCount(): number {
    this.cancelQueuedCountRefresh();
    const conflicts = this.scanConflicts();
    this.updateTrackedConflicts(conflicts);
    return this.conflictCount;
  }

  stop(): void {
    this.cancelQueuedCountRefresh();
  }

  /**
   * Opens the pane on user request, following Obsidian's documented
   * activate-view pattern: reuse a leaf of this type if the workspace already
   * has one, otherwise create one in the right sidebar, then reveal it.
   *
   * The pane is deliberately never created automatically at startup. Obsidian
   * saves open leaves with the workspace layout and restores them itself, so
   * the plugin only creates a leaf when the user asks for it; creating one on
   * every load would reopen a pane the user closed and, while restored leaves
   * are still being attached, can add a duplicate.
   */
  async openPane(): Promise<void> {
    const { workspace } = this.deps.plugin.app;
    let leaf: WorkspaceLeaf | null =
      workspace.getLeavesOfType(SYNCH_CONFLICT_VIEW_TYPE)[0] ?? null;

    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: SYNCH_CONFLICT_VIEW_TYPE, active: true });
    }

    // Awaiting reveal also loads the view if Obsidian deferred it.
    await workspace.revealLeaf(leaf);
  }

  /** Vault files that look like conflict copies, newest first. */
  async listConflicts(): Promise<SynchConflictFile[]> {
    const conflicts = this.scanConflicts();
    this.updateTrackedConflicts(conflicts);
    return conflicts;
  }

  private updateTrackedConflicts(conflicts: SynchConflictFile[]): void {
    const nextTracked = new Set<string>();
    for (const conflict of conflicts) {
      nextTracked.add(conflict.originalPath);
      nextTracked.add(conflict.copyPath);
    }
    this.trackedPaths = nextTracked;

    if (conflicts.length !== this.conflictCount) {
      this.conflictCount = conflicts.length;
      this.deps.onConflictCountChange?.(this.conflictCount);
    }
  }

  /** Capture the exact bytes to compare and later validate, even for images. */
  async previewConflict(copyPath: string): Promise<ConflictPreview> {
    const originalPath = this.originalPathFor(copyPath);
    this.assertEditorsSaved(originalPath, copyPath);
    const { original, copy } = await this.readPair(originalPath, copyPath);
    const originalText = original ? decodeConflictText(original.bytes) : null;
    const copyText = decodeConflictText(copy.bytes);
    return {
      originalFile: original ? { path: original.path, bytes: original.bytes } : null,
      copyFile: { path: copy.path, bytes: copy.bytes },
      original: originalText,
      copy: copyText,
      merged: mergeSides(originalPath, originalText, copyText),
    };
  }

  async resolveConflict(
    copyPath: string,
    action: ConflictAction,
    displayedPreview: ConflictSnapshot,
  ): Promise<void> {
    if (!displayedPreview) {
      throw new Error("Open the conflict comparison before resolving.");
    }
    if ("kind" in displayedPreview && this.hidden.has(copyPath)) throw filesChanged();
    const originalPath = this.originalPathFor(copyPath);
    if (
      displayedPreview.copyFile.path !== copyPath ||
      (displayedPreview.originalFile && displayedPreview.originalFile.path !== originalPath)
    ) {
      throw filesChanged();
    }

    // All actions validate the pair the user reviewed. A missing original is
    // also part of the snapshot: a newly created file must never be overwritten.
    const current = await this.readPair(originalPath, copyPath);
    if ("kind" in displayedPreview) {
      const { originalFile, copyFile } = displayedPreview;
      if (
        !(await matchesConflictDigest(current.original, originalFile)) ||
        !(await matchesConflictDigest(current.copy, copyFile))
      ) throw filesChanged();
    } else {
      this.assertPairMatches(current, displayedPreview.originalFile, displayedPreview.copyFile);
    }
    let expectedOriginal = current.original?.bytes ?? null;

    if (action === "keep-original") {
      if (!current.original) throw filesChanged();
    } else {
      const originalText = current.original ? decodeConflictText(current.original.bytes) : null;
      const copyText = decodeConflictText(current.copy.bytes);
      if (action === "merge" && mergeSides(originalPath, originalText, copyText) === null) {
        throw new Error("These versions cannot be merged automatically.");
      }

      // An automatic merge is append-only, so only custom merges need new bytes.
      let replacementText = copyText;
      expectedOriginal = current.copy.bytes;
      if (typeof action === "object") {
        if (originalText === null || copyText === null || isImagePath(originalPath)) {
          throw new Error("These versions cannot be merged as text.");
        }
        replacementText = action.mergedText;
        expectedOriginal = new TextEncoder().encode(replacementText);
      }
      const { vault } = this.deps.plugin.app;

      if (!current.original) {
        await this.ensureParentFolders(originalPath);
        this.assertEditorsSaved(originalPath, copyPath);
        this.assertCurrent(current.copy);
        if (vault.getAbstractFileByPath(originalPath)) throw filesChanged();
        // createBinary fails if another writer creates the path during I/O.
        await vault.createBinary(originalPath, toArrayBuffer(expectedOriginal));
      } else if (originalText !== null && replacementText !== null) {
        // Check and write together, including edits arriving after the preflight.
        const original = current.original;
        await vault.process(original.file, (content) => {
          this.assertEditorsSaved(originalPath, copyPath);
          this.assertCurrent(original);
          this.assertCurrent(current.copy);
          if (content !== originalText) throw filesChanged();
          return replacementText;
        });
      } else {
        // Obsidian has no binary compare-and-swap API. Revalidate handles/stats
        // immediately before its write and retain the copy if post-write checks
        // detect an intervening edit. Edits inside modifyBinary cannot be made
        // conditional; replace this with binary CAS if Obsidian exposes one.
        this.assertEditorsSaved(originalPath, copyPath);
        this.assertCurrent(current.original);
        this.assertCurrent(current.copy);
        await vault.modifyBinary(current.original.file, toArrayBuffer(expectedOriginal));
      }
    }

    // A copy can be edited while the original's write is pending. Never trash
    // those newer bytes; likewise preserve it if the original changed/disappeared.
    const finalPair = action === "keep-original"
      ? current
      : await this.readPair(originalPath, copyPath);
    this.assertPairMatches(
      finalPair,
      expectedOriginal ? { path: originalPath, bytes: expectedOriginal } : null,
      current.copy,
    );
    if (!finalPair.original) throw filesChanged();
    this.assertEditorsSaved(originalPath, copyPath);
    this.assertCurrent(finalPair.original);
    this.assertCurrent(finalPair.copy);
    // Respect the user's configured trash setting. The API has no conditional
    // trash operation, so keep the final checks adjacent to the call.
    await this.deps.plugin.app.fileManager.trashFile(finalPair.copy.file);
    this.hidden.delete(copyPath);
    this.refreshConflictCount();
  }

  hideConflict(copyPath: string): void {
    this.hidden.add(copyPath);
    this.refreshConflictCount();
  }

  refreshViews(paths?: readonly string[]): void {
    for (const leaf of this.deps.plugin.app.workspace.getLeavesOfType(
      SYNCH_CONFLICT_VIEW_TYPE,
    )) {
      const view = leaf.view;
      if (view instanceof SynchConflictView) {
        view.queueRefresh(paths);
      }
    }
    this.queueCountRefresh(paths);
  }

  queueCountRefresh(paths?: readonly string[]): void {
    // Folder events omit paths because they can move whole conflict subtrees.
    if (paths && !paths.some((path) =>
      getConflictOriginalPath(path) !== null || this.trackedPaths.has(path),
    )) {
      return;
    }
    if (this.countRefreshTimer !== null) return;
    this.countRefreshTimer = window.setTimeout(() => {
      this.countRefreshTimer = null;
      this.refreshConflictCount();
    }, CONFLICT_COUNT_REFRESH_DEBOUNCE_MS);
  }

  private cancelQueuedCountRefresh(): void {
    if (this.countRefreshTimer !== null) {
      window.clearTimeout(this.countRefreshTimer);
      this.countRefreshTimer = null;
    }
  }

  private scanConflicts(): SynchConflictFile[] {
    const files: ConflictVaultFile[] = [];
    for (const file of this.deps.plugin.app.vault.getFiles()) {
      if (!(file instanceof TFile)) {
        continue;
      }

      // V2 copies are local and v3 copies sync. Show both, but skip
      // hidden folders such as the Obsidian configuration directory.
      if (file.path.split("/").some((segment) => segment.startsWith("."))) {
        continue;
      }

      files.push({
        path: file.path,
        stat: { size: file.stat.size, mtime: file.stat.mtime },
      });
    }

    return findConflictFiles(files).filter(
      (conflict) => !this.hidden.has(conflict.copyPath),
    );
  }

  private originalPathFor(copyPath: string): string {
    const originalPath = getConflictOriginalPath(copyPath);
    if (
      !originalPath ||
      copyPath.split("/").some((part) => part.startsWith(".")) ||
      !(this.deps.plugin.app.vault.getAbstractFileByPath(copyPath) instanceof TFile)
    ) {
      throw new Error("This file is not a conflict copy.");
    }
    return originalPath;
  }

  private async readPair(originalPath: string, copyPath: string): Promise<ConflictPair> {
    const original = await this.readSnapshot(originalPath);
    const copy = await this.readSnapshot(copyPath);
    if (!copy) throw filesChanged();
    if (original) this.assertCurrent(original);
    else if (this.deps.plugin.app.vault.getAbstractFileByPath(originalPath)) throw filesChanged();
    this.assertCurrent(copy);
    return { original, copy };
  }

  private async readSnapshot(path: string): Promise<CapturedFile | null> {
    const { vault } = this.deps.plugin.app;
    const file = vault.getAbstractFileByPath(path);
    if (!file) return null;
    if (!(file instanceof TFile)) throw filesChanged();
    const stat = { mtime: file.stat.mtime, size: file.stat.size };
    const bytes = new Uint8Array(await vault.readBinary(file));
    const snapshot = { path, file, stat, bytes };
    this.assertCurrent(snapshot);
    return snapshot;
  }

  // A pending editor save is invisible to the on-disk snapshot checks.
  private assertEditorsSaved(originalPath: string, copyPath: string): void {
    this.deps.plugin.app.workspace.iterateAllLeaves(({ view }) => {
      if (!(view instanceof TextFileView) || !view.file) return;
      if (view.file.path !== originalPath && view.file.path !== copyPath) return;
      if (view.getViewData() !== view.data) throw new Error(t("conflict.unsaved"));
    });
  }

  private assertCurrent(snapshot: CapturedFile): void {
    const file = this.deps.plugin.app.vault.getAbstractFileByPath(snapshot.path);
    if (
      !(file instanceof TFile) || file !== snapshot.file || file.path !== snapshot.path ||
      file.stat.mtime !== snapshot.stat.mtime || file.stat.size !== snapshot.stat.size
    ) throw filesChanged();
  }

  private assertPairMatches(
    pair: ConflictPair,
    original: ConflictFileSnapshot | null,
    copy: ConflictFileSnapshot,
  ): void {
    if (
      Boolean(pair.original) !== Boolean(original) ||
      (pair.original && original && !sameConflictBytes(pair.original.bytes, original.bytes)) ||
      !sameConflictBytes(pair.copy.bytes, copy.bytes)
    ) throw filesChanged();
  }

  private async ensureParentFolders(path: string): Promise<void> {
    const parts = path.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      if (!part) continue;
      current = current ? `${current}/${part}` : part;
      if (!(this.deps.plugin.app.vault.getAbstractFileByPath(current) instanceof TFolder)) {
        await this.deps.plugin.app.vault.createFolder(current).catch(() => undefined);
      }
    }
  }
}

interface CapturedFile extends ConflictFileSnapshot {
  file: TFile;
  stat: { mtime: number; size: number };
}

interface ConflictPair {
  original: CapturedFile | null;
  copy: CapturedFile;
}

function filesChanged(): Error {
  return new Error("The files changed. Open the comparison and review them again.");
}
