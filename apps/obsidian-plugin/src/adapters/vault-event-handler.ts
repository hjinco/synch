import { TFile, type Plugin, type TAbstractFile } from "obsidian";

import type { ChangedFile, LocalFileEvent, SyncChangeSourceContext } from "@synch/sync-runtime";
import type { ObsidianSyncVaultAdapter } from "./vault-adapter";

import type { StartupVaultChange, VaultEventReadiness } from "./startup-vault-changes";
import { isInternalDelete, recentlyReplaced } from "./replacements";
import { isReplacementPath } from "./replacements/host-files";

export interface SyncVaultEventHandlerDeps extends SyncChangeSourceContext {
  plugin: Plugin;
  readiness: VaultEventReadiness;
  vaultAdapter: ObsidianSyncVaultAdapter;
}

export class SyncVaultEventHandler {
  constructor(private readonly deps: SyncVaultEventHandlerDeps) {}

  register(): void {
    const { plugin, readiness } = this.deps;
    readiness.registerReplay((change, file, signal) => this.applyPathChange(change, file, signal));

    plugin.registerEvent(plugin.app.vault.on("create", file => {
      void this.fileChanged("create", file);
    }));
    plugin.registerEvent(plugin.app.vault.on("modify", file => {
      void this.fileChanged("modify", file);
    }));

    plugin.registerEvent(
      plugin.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile)) return this.deps.vaultAdapter.forgetFolder(oldPath);
        this.pathChanged({ operation: "rename", oldPath, path: file.path }, file);
      }),
    );

    plugin.registerEvent(
      plugin.app.vault.on("delete", (file) => {
        if (file instanceof TFile) this.pathChanged({ operation: "delete", path: file.path }, file);
        else this.deps.vaultAdapter.forgetFolder(file.path);
      }),
    );
  }

  private pathChanged(change: StartupVaultChange, file: TFile): void {
    const signal = this.deps.readiness.activeConnection;
    if (!signal) {
      if (!isReplacementPath(change.path)) this.deps.readiness.capture(change, file);
      return;
    }
    void this.applyPathChange(change, file, signal).catch(error => this.reportError(change, error, signal));
  }

  private async applyPathChange(change: StartupVaultChange, file: TFile | null, signal: AbortSignal): Promise<void> {
    if (signal.aborted || !this.deps.hasActiveRemoteVaultSession() || isReplacementPath(change.path)) return;
    const { vaultAdapter } = this.deps;
    const current = () => !signal.aborted;
    if (change.operation === "delete") {
      const { app } = this.deps.plugin;
      const { path } = change;
      if (!vaultAdapter.isSyncablePath(path)) return;
      // Submit before any I/O so a later create cannot overtake this delete.
      await this.deps.handleLocalChange(recentlyReplaced(app, path) ? {
        operation: "watch",
        path,
        inspect: async () => await isInternalDelete(app, path) ? null : "missing",
      } : change, current);
      if (current() && !recentlyReplaced(app, path)) await vaultAdapter.pruneParents(path);
      return;
    }

    // Startup replay can follow a second move. Both the recorded destination
    // and the live file must be included before we can read its contents.
    const [from, to] = vaultAdapter.filterSyncPaths(file ? [change.oldPath, change.path] : [change.oldPath]);
    const fromIncluded = Boolean(from);
    const destination = file && to && (file.path === change.path || vaultAdapter.isSyncablePath(file.path))
      ? this.changedFile(file) : null;
    if (!fromIncluded && !destination) return;
    await this.deps.handleLocalChange({ ...change, fromIncluded, file: destination }, current);
    if (current() && fromIncluded && !isReplacementPath(change.path)) await vaultAdapter.pruneParents(change.oldPath);
  }

  private changedFile(file: TFile): ChangedFile {
    return {
      readBytes: () => this.deps.vaultAdapter.readFile(file),
      get stat() { return file.stat; },
      currentStat: () => this.deps.vaultAdapter.statFile(file.path),
    };
  }

  private async fileChanged(operation: "create" | "modify", file: TAbstractFile): Promise<void> {
    const connection = this.deps.readiness.activeConnection;
    if (!connection || !(file instanceof TFile) || !this.deps.hasActiveRemoteVaultSession()) return;

    // Obsidian can rename the same TFile while the mutation is queued.
    const path = file.path;
    if (!path || !this.deps.vaultAdapter.isSyncablePath(path)) return;
    await this.deps.handleLocalChange(
      { operation, path, file: this.changedFile(file) },
      () => this.deps.readiness.activeConnection === connection,
    ).catch(error => this.reportError({ operation, path }, error, connection));
  }

  private reportError(event: LocalFileEvent, error: unknown, connection: AbortSignal): void {
    if (this.deps.readiness.activeConnection !== connection) return;
    try {
      this.deps.onError(error, event);
    } catch {
      // Keep later vault events flowing even if the error reporter fails.
    }
  }
}
