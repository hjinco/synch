import type { ContentReservation } from "../content/content-runtime";
import { SyncStateChangedError } from "../errors";
import { syncStateCoordinator, withSyncState } from "../state/concurrency/coordinator";
import type { RecoveryDeps, RecoveryStore } from "./contracts";
import { DownloadRecovery } from "./download";
import { JournalFiles } from "./files";
import { TextMergeRecovery } from "./text-merge";

export class WriteRecovery {
  private readonly checked = new WeakMap<RecoveryStore, Promise<void>>();

  private readonly files: JournalFiles;
  readonly merges: TextMergeRecovery;
  readonly downloads: DownloadRecovery;

  constructor(private readonly deps: RecoveryDeps) {
    this.files = new JournalFiles(deps);
    this.merges = new TextMergeRecovery(deps, this.files);
    this.downloads = new DownloadRecovery(deps, this.files);
  }

  invalidate(store: RecoveryStore): void {
    this.checked.delete(store);
  }

  recover(store: RecoveryStore): Promise<void> {
    const checked = this.checked.get(store);
    if (checked) return checked;
    const recovery = this.recoverAll(store).catch((error: unknown) => {
      this.invalidate(store);
      throw error;
    });
    this.checked.set(store, recovery);
    return recovery;
  }

  private async recoverAll(store: RecoveryStore): Promise<void> {
    await this.deps.vaultAdapter.recoverInterruptedWrites?.();
    for (const entryId of await store.textMerges.listEntryIds()) {
      // Neither store exposes the payload size without materializing it.
      // Admit this rare operation alone, before reading ciphertext or taking locks.
      const reservation = await this.deps.contentRuntime.reserveExclusive();
      try {
        await this.recoverEntry(store, entryId, reservation);
      } finally {
        reservation.release();
      }
    }
  }

  private async recoverEntry(store: RecoveryStore, entryId: string, reservation: ContentReservation): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      let entered = false;
      const snapshot = syncStateCoordinator(store).watch();
      try {
        const intent = await store.textMerges.get(entryId);
        if (!intent) return;
        const { path } = intent;
        if (await this.files.isExcluded(path)) {
          this.invalidate(store);
          break;
        }
        const paths = intent.kind === "download" && intent.localPath ? [path, intent.localPath] : [path];
        await withSyncState(store, { entryIds: [entryId], paths }, async () => {
          entered = true;
          const finished = intent.kind === "download"
            ? await this.downloads.recover(store, intent, reservation)
            : await this.merges.recover(store, intent, reservation);
          if (!finished) return this.invalidate(store);
          if (intent.kind === "download") {
            await this.deps.vaultAdapter.discardStagedWrite?.(intent.journalId);
          }
          await store.textMerges.remove(entryId);
        }, snapshot);
        break;
      } catch (error) {
        // Only retry stale lock discovery. Recovery may already have moved a file.
        if (entered || !(error instanceof SyncStateChangedError) || attempt >= 2) throw error;
      } finally {
        snapshot.dispose();
      }
    }
  }
}
