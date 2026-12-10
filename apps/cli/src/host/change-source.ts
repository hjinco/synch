import { normalizeVaultPath, isReservedSyncPath } from "@synch/sync-runtime/rules";
import path from "node:path";

import { watch, type FSWatcher } from "chokidar";


import type {
  ChangedFile,
  SyncChangeSource,
  SyncChangeSourceContext,
} from "@synch/sync-runtime";
import { VAULT_TMP_FILE_MARKER, type NodeSyncVaultAdapter } from "./vault-adapter";

const DEFAULT_EVENT_DEBOUNCE_MS = 200;
const DEFAULT_RECONCILE_DEBOUNCE_MS = 2_000;

export interface NodeFsChangeSourceDeps {
  vaultPath: string;
  vaultAdapter: NodeSyncVaultAdapter;
  isSyncableConfigPath?: (vaultRelativePath: string) => boolean;
  /**
   * Requests a full local reconcile for changes the watcher cannot attribute
   * to a single file (e.g. after a watcher error dropped events). Wired by
   * the watch command.
   */
  requestReconcile?: () => void;
  eventDebounceMs?: number;
  reconcileDebounceMs?: number;
  /**
   * Test support: poll instead of native FS events. Native backends (e.g.
   * fsevents on macOS) can permanently drop changes made in a short window
   * after the watcher reports ready, which makes tests nondeterministic.
   * Production callers rely on the startup reconcile to cover that window.
   */
  usePolling?: boolean;
}

export class NodeFsChangeSource implements SyncChangeSource {
  private context: SyncChangeSourceContext | null = null;
  private watcher: FSWatcher | null = null;
  private ready: Promise<void> = Promise.resolve();
  private readonly pendingPaths = new Map<string, ReturnType<typeof setTimeout>>();
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: NodeFsChangeSourceDeps) {}

  start(context: SyncChangeSourceContext): void {
    if (this.watcher) {
      return;
    }

    this.context = context;
    const watcher = watch(this.deps.vaultPath, {
      ignoreInitial: true,
      followSymlinks: false,
      ignored: (watchedPath) => this.isIgnoredAbsolutePath(watchedPath),
      ...(this.deps.usePolling ? { usePolling: true, interval: 25 } : {}),
    });
    watcher.on("add", (eventPath) => this.handlePathEvent(eventPath));
    watcher.on("change", (eventPath) => this.handlePathEvent(eventPath));
    watcher.on("unlink", (eventPath) => this.handlePathEvent(eventPath));
    watcher.on("addDir", () => this.scheduleReconcile());
    watcher.on("unlinkDir", () => this.scheduleReconcile());
    watcher.on("error", (error) => {
      context.onError(error);
      // Events may have been dropped; fall back to a full reconcile.
      this.scheduleReconcile();
    });
    this.ready = new Promise((resolve) => watcher.once("ready", resolve));
    this.watcher = watcher;
  }

  /** Resolves once the watcher finished its initial scan (used by tests). */
  async whenReady(): Promise<void> {
    await this.ready;
  }

  stop(): void {
    void this.watcher?.close();
    this.watcher = null;
    for (const timer of this.pendingPaths.values()) {
      clearTimeout(timer);
    }
    this.pendingPaths.clear();
    if (this.reconcileTimer) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
  }

  private handlePathEvent(absolutePath: string): void {
    const relativePath = this.toVaultRelativePath(absolutePath);
    if (relativePath) {
      this.schedulePath(relativePath);
    }
  }

  private toVaultRelativePath(absolutePath: string): string | null {
    const relative = path.relative(this.deps.vaultPath, absolutePath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }

    return normalizeVaultPath(relative.split(path.sep).join("/"));
  }

  private isIgnoredAbsolutePath(absolutePath: string): boolean {
    const relativePath = this.toVaultRelativePath(absolutePath);
    if (relativePath === null) {
      // Never ignore the vault root itself.
      return false;
    }

    // Skip atomic-write temp files and hard-reserved trees (.synch, .git,
    // .trash, node_modules); the latter also keeps their directories out of
    // the watcher entirely, which conserves inotify watches on Linux.
    return (
      relativePath.includes(VAULT_TMP_FILE_MARKER) ||
      isReservedSyncPath(relativePath)
    );
  }

  private schedulePath(relativePath: string): void {
    const existing = this.pendingPaths.get(relativePath);
    if (existing) {
      clearTimeout(existing);
    }

    this.pendingPaths.set(
      relativePath,
      setTimeout(() => {
        this.pendingPaths.delete(relativePath);
        this.dispatchPath(relativePath);
      }, this.deps.eventDebounceMs ?? DEFAULT_EVENT_DEBOUNCE_MS),
    );
  }

  private dispatchPath(relativePath: string): void {
    const context = this.context;
    if (!context || !context.hasActiveRemoteVaultSession()) {
      return;
    }

    void context.handleLocalChange({
      operation: "watch", path: relativePath, inspect: () => this.inspectPath(relativePath),
    }).then(result => {
      // An excluded link can disappear without a tracked local delete.
      if (result === "untracked-delete") this.scheduleReconcile();
    }).catch(error => {
      try {
        context.onError(error, { operation: "modify", path: relativePath });
      } catch {
        // Keep later watch events flowing even if the error reporter fails.
      }
    });
  }

  private async inspectPath(relativePath: string): Promise<ChangedFile | "missing" | null> {
    const { vaultAdapter } = this.deps;
    if (await vaultAdapter.isExcludedPath(relativePath)) {
      this.scheduleReconcile();
      return null;
    }
    const syncable = vaultAdapter.isSyncablePath(relativePath) || this.deps.isSyncableConfigPath?.(relativePath);
    const stat = await vaultAdapter.statFile(relativePath);
    if (!syncable) return null;
    if (stat) return {
      stat,
      currentStat: () => vaultAdapter.statFile(relativePath),
      readBytes: () => vaultAdapter.readBytes(relativePath),
    };
    // Directories have their own child events.
    return await vaultAdapter.exists(relativePath) ? null : "missing";
  }

  private scheduleReconcile(): void {
    if (!this.deps.requestReconcile || this.reconcileTimer) {
      return;
    }

    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      this.deps.requestReconcile?.();
    }, this.deps.reconcileDebounceMs ?? DEFAULT_RECONCILE_DEBOUNCE_MS);
  }
}
