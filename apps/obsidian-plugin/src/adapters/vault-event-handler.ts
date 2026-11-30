import { TFile, type Plugin } from "obsidian";

import type { SyncChangeSourceContext } from "@synch/sync-client/engine";
import type { ObsidianSyncVaultAdapter } from "./vault-adapter";

import type { StartupVaultChange, VaultEventReadiness } from "./startup-vault-changes";

type VaultFileEvent = Parameters<NonNullable<SyncChangeSourceContext["onFileQueued"]>>[0];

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

    plugin.registerEvent(
      plugin.app.vault.on("create", (file) => {
        const syncableFile = this.deps.vaultAdapter.asSyncableFile(file);
        const path = syncableFile?.path;
        if (!syncableFile || !path) {
          return;
        }

        void this.run({ operation: "create", path }, async () => {
          await this.recordUpsert("create", path, syncableFile);
        });
      }),
    );

    plugin.registerEvent(
      plugin.app.vault.on("modify", (file) => {
        const syncableFile = this.deps.vaultAdapter.asSyncableFile(file);
        const path = syncableFile?.path;
        if (!syncableFile || !path) {
          return;
        }

        void this.run({ operation: "modify", path }, async () => {
          await this.recordUpsert("modify", path, syncableFile);
        });
      }),
    );

    plugin.registerEvent(
      plugin.app.vault.on("rename", (file, oldPath) => {
        if (!(file instanceof TFile)) return;
        this.pathChanged({ operation: "rename", oldPath, path: file.path }, file);
      }),
    );

    plugin.registerEvent(
      plugin.app.vault.on("delete", (file) => {
        if (file instanceof TFile) this.pathChanged({ operation: "delete", path: file.path }, file);
      }),
    );
  }

  private pathChanged(change: StartupVaultChange, file: TFile): void {
    const signal = this.deps.readiness.activeConnection;
    if (!signal) {
      this.deps.readiness.capture(change, file);
      return;
    }
    void this.applyPathChange(change, file, signal).catch(error => this.reportError(change, error, signal));
  }

  private async applyPathChange(change: StartupVaultChange, file: TFile | null, signal: AbortSignal): Promise<void> {
    const { vaultAdapter, eventRecorder } = this.deps;
    const oldPath = change.operation === "rename" ? change.oldPath : change.path;
    const fromSyncable = vaultAdapter.isSyncablePath(oldPath);
    const canRead = change.operation === "rename" && file && vaultAdapter.isSyncablePath(change.path)
      && vaultAdapter.isSyncablePath(file.path);
    if ((!fromSyncable && !canRead) || !this.deps.hasActiveRemoteVaultSession()) return;

    await this.deps.runLocalMutationWork(async () => {
      if (signal.aborted) return;
      if (canRead && fromSyncable) {
        const changed = eventRecorder.recordRenameFromFile
          ? await eventRecorder.recordRenameFromFile(oldPath, change.path, () => vaultAdapter.readFile(file), file.stat)
          : await eventRecorder.recordRename(oldPath, change.path, await vaultAdapter.readFile(file), file.stat);
        this.notifyLocalChangeIfNeeded(changed, change);
      } else if (fromSyncable) {
        this.notifyLocalChangeIfNeeded(await eventRecorder.recordDelete(oldPath), { ...change, path: oldPath });
      } else if (canRead) {
        await this.recordUpsert("rename", change.path, file, oldPath);
      }
    }, change.operation);
  }

  private async recordUpsert(
    operation: "create" | "modify" | "rename",
    path: string,
    file: TFile,
    oldPath?: string,
  ): Promise<void> {
    const changed = this.deps.eventRecorder.recordUpsertFromFile
      ? await this.deps.eventRecorder.recordUpsertFromFile(
          path,
          async () => await this.deps.vaultAdapter.readFile(file),
          file.stat,
        )
      : await this.deps.eventRecorder.recordUpsert(
          path,
          await this.deps.vaultAdapter.readFile(file),
          file.stat,
        );
    this.notifyLocalChangeIfNeeded(changed, { operation, path, oldPath });
  }

  private async run(
    event: VaultFileEvent,
    work: () => Promise<void>,
  ): Promise<void> {
    const connection = this.deps.readiness.activeConnection;
    if (!connection || !this.deps.hasActiveRemoteVaultSession()) {
      return;
    }

    await this.deps.runLocalMutationWork(async () => {
      if (this.deps.readiness.activeConnection === connection) await work();
    }, event.operation).catch(error => this.reportError(event, error, connection));
  }

  private reportError(event: VaultFileEvent, error: unknown, connection: AbortSignal): void {
    if (this.deps.readiness.activeConnection !== connection) return;
    try {
      this.deps.onFileError?.({ ...event, error });
      this.deps.onError(error);
    } catch {
      // Keep later vault events flowing even if the error reporter fails.
    }
  }

  private notifyLocalChangeIfNeeded(
    changed: boolean,
    event: VaultFileEvent,
  ): void {
    if (changed) {
      this.deps.onFileQueued?.(event);
      this.deps.notifyLocalChange();
    }
  }
}
