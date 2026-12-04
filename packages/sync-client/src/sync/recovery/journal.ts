import { withSyncState } from "../state/concurrency/coordinator";
import type { PullWriteIntent } from "../store/records";
import type { RecoveryDeps, RecoveryStore } from "./contracts";
import { DownloadRecovery } from "./download";
import { JournalFiles } from "./files";
import { TextMergeRecovery } from "./text-merge";

function journalId(intent: PullWriteIntent): string {
  return intent.kind === "download" ? intent.journalId : intent.mutation.mutationId;
}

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
      const initial = await store.textMerges.get(entryId);
      if (!initial) continue;
      const { path } = initial;
      if (await this.files.isExcluded(path)) {
        this.invalidate(store);
        continue;
      }

      const size = initial.kind === "download"
        ? (initial.source?.ciphertext?.length ?? 0) + (initial.target.ciphertext?.length ?? 0)
        : (initial.staged?.sourceCiphertext.length ?? 0) + (initial.staged?.mergedCiphertext.length ?? 0);
      const reservation = await this.deps.contentRuntime.reserve(size);
      try {
        const paths = initial.kind === "download" && initial.localPath ? [path, initial.localPath] : [path];
        await withSyncState(store, { entryIds: [entryId], paths }, async () => {
          const intent = await store.textMerges.get(entryId);
          if (!intent || journalId(intent) !== journalId(initial)) return;
          const finished = intent.kind === "download"
            ? await this.downloads.recover(store, intent, reservation)
            : await this.merges.recover(store, intent, reservation);
          if (finished) {
            if (intent.kind === "download") {
              await this.deps.vaultAdapter.discardStagedWrite?.(intent.journalId);
            }
            await store.textMerges.remove(entryId);
          } else this.invalidate(store);
        });
      } finally {
        reservation.release();
      }
    }
  }
}
