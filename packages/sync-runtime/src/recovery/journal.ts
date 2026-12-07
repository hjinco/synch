import type { Snapshot } from "../wasm/recovery-ports";
import type { ContentReservation } from "../content/content-runtime";
import type { PullWriteIntent, SyncEntryStateRow } from "../store/records";
import { wasmPath } from "../rules/wasm-path";
import { wasmRuntime } from "../wasm/runtime";
import { stateStore, syncStateCoordinator } from "../state/coordination";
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
    const invalidate = () => {
      if (this.checked.get(store) === recovery) this.invalidate(store);
    };
    const recovery = this.recoverAll(store).then(complete => {
      if (!complete) invalidate();
    }, error => {
      invalidate();
      throw error;
    });
    this.checked.set(store, recovery);
    return recovery;
  }

  private recoverAll(store: RecoveryStore) {
    // Only project metadata across WASM. The current intent owns the ciphertext
    // and its exclusive reservation until Rust finishes replay and cleanup.
    let reservation: ContentReservation | undefined;
    let intent: PullWriteIntent | null = null;
    let writer: { dispose(): void } | undefined;
    return wasmRuntime().recoverPendingWrites(syncStateCoordinator(store), stateStore(store), {
      restoreFiles: async () => { await this.deps.vaultAdapter.recoverInterruptedWrites?.(); },
      intents: () => store.textMerges.listEntryIds(),
      reserveReplay: async () => { reservation = await this.deps.contentRuntime.reserveExclusive(); },
      releaseReplay() {
        try {
          writer?.dispose();
        } finally {
          writer = undefined;
          intent = null;
          reservation?.release();
          reservation = undefined;
        }
      },
      async load(id) {
        intent = null;
        intent = await store.textMerges.get(id) ?? null;
        if (!intent) return null;
        const path = wasmPath(intent.path);
        if (intent.kind !== "download") return { path };
        return { path, localPath: intent.localPath && wasmPath(intent.localPath), journalId: intent.journalId };
      },
      skipPath: path => this.files.isExcluded(path),
      openReplay: async () => {
        if (!intent || !reservation) throw new Error("Missing journal reservation.");
        const snapshot = recoverySnapshot(intent, await store.getEntryStateById(intent.entryId));
        const replay = intent.kind === "download"
          ? this.downloads.open(store, intent, reservation, snapshot)
          : this.merges.open(store, intent, reservation);
        writer = replay.io;
        return { ...replay, snapshot };
      },
      discard: async id => { await this.deps.vaultAdapter.discardStagedWrite?.(id); },
      remove: id => store.textMerges.remove(id),
    });
  }
}

// Explicitly project metadata. A journal can hold several complete encrypted files.
function recoverySnapshot(intent: PullWriteIntent, state: SyncEntryStateRow | null): Snapshot {
  const dirty = state?.dirty;
  return {
    remoteRevision: state?.remote?.revision,
    remoteBlobId: state?.remote?.blobId,
    local: state?.local && { path: state.local.path, hash: state.local.hash, deleted: state.local.deleted },
    pending: dirty && {
      mutationId: dirty.mutationId, op: dirty.op, baseRevision: dirty.baseRevision,
      baseBlobId: dirty.baseBlobId, hash: dirty.hash,
    },
    intent: intent.kind === "download" ? {
      kind: "download", installedPath: intent.localPath ?? intent.path, revision: intent.revision,
      pendingMutationId: intent.pendingMutationId, sourceHash: intent.source?.hash,
      targetHash: intent.target.hash, restorePrevious: intent.displaced?.restorePrevious,
    } : {
      kind: "merge", path: intent.path, revision: intent.mutation.baseRevision,
      baseBlobId: intent.mutation.baseBlobId, sourceMutationId: intent.sourceMutationId,
      sourceHash: intent.sourceHash, mergedHash: intent.mutation.hash,
      installed: !!intent.installed, keepSource: !!intent.keepSource, staged: !!intent.staged,
    },
  };
}
