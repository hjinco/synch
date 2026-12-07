import { wasmRuntime } from "../wasm/runtime";
import type { MergeIO, Snapshot } from "../wasm/recovery-ports";
import type { HashedBytes } from "../content/content";
import type { ContentReservation } from "../content/content-runtime";
import { LocalFilesChangedError } from "../errors";
import type { TextMergeIntent } from "../store/records";
import { replaceVaultTextIfUnchanged } from "../vault/vault-writer";
import type { RecoveryDeps, RecoveryStore } from "./contracts";
import { isInterruptedWrite, JournalFiles } from "./files";

function mergeRemoteState({ entryId, path, mutation, remoteUpdatedAt }: TextMergeIntent) {
  return {
    entryId, path, revision: mutation.baseRevision, blobId: mutation.baseBlobId,
    hash: mutation.baseHash, updatedAt: remoteUpdatedAt, deleted: false,
  };
}

export async function commitTextMerge(store: RecoveryStore, intent: TextMergeIntent): Promise<void> {
  const { entryId, path, mutation } = intent;
  await store.applyRemoteState(mergeRemoteState(intent));
  await store.replaceDirtyEntry(mutation, { requireBaseBlob: true });
  await store.applyLocalState({
    entryId, path, blobId: mutation.blobId, hash: mutation.hash, deleted: false,
    updatedAt: mutation.createdAt, localMtime: null, localSize: null,
  });
}

export class TextMergeRecovery {
  constructor(private readonly deps: RecoveryDeps, private readonly files: JournalFiles) {}

  recover(store: RecoveryStore, intent: TextMergeIntent, reservation: ContentReservation, snapshot: Snapshot) {
    return this.withMerge(store, intent, reservation, io =>
      wasmRuntime().replayMerge(io, mergeRemoteState(intent), snapshot));
  }

  preserveMergeBesideSource(
    store: RecoveryStore, intent: TextMergeIntent, merged: HashedBytes, reservation: ContentReservation,
  ) {
    return this.withMerge(store, intent, reservation, io =>
      wasmRuntime().preserveMerge(io, mergeRemoteState(intent), intent.path, merged.hash), merged);
  }

  private withMerge(
    store: RecoveryStore, intent: TextMergeIntent, reservation: ContentReservation,
    work: (io: MergeIO) => Promise<boolean>, prepared?: HashedBytes,
  ) {
    const { entryId, mutation, staged } = intent;
    let disk: HashedBytes | null = null;
    return this.files.withJournal(store, mergeRemoteState(intent), io => work({
      ...io,
      source: async path => {
        const owner = await store.getLocalStateByPath(path);
        disk = owner && owner.entryId !== entryId ? null : await this.files.readFile(path, reservation);
        return disk?.hash ?? null;
      },
      copy: async () => {
        let content = prepared;
        if (!content) {
          if (!staged) throw new Error("Missing staged merge");
          const bytes = await this.files.readStaged(staged.mergedCiphertext, mutation.blobId, mutation.hash);
          content = { bytes, hash: mutation.hash };
        }
        return this.files.saveRecoveryCopy(intent, mutation.createdAt, content, reservation);
      },
      repairMerge: async check => {
        if (!staged) throw new Error("Missing staged merge");
        return this.recoverInterruptedWrite(intent, staged, check ? disk : null, reservation);
      },
      markInstalled: () => store.textMerges.put({ ...intent, installed: true }),
      commitMerge: () => commitTextMerge(store, intent),
    }));
  }

  private async recoverInterruptedWrite(
    intent: TextMergeIntent, staged: NonNullable<TextMergeIntent["staged"]>,
    disk: HashedBytes | null, reservation: ContentReservation,
  ): Promise<boolean> {
    const { mutation, path } = intent;
    const { sourceBlobId, sourceCiphertext, mergedCiphertext } = staged;
    reservation.retain((sourceCiphertext.length + mergedCiphertext.length) * 4);
    const merged = await this.files.readStaged(mergedCiphertext, mutation.blobId, mutation.hash);
    if (disk && this.deps.vaultAdapter.canCompareTextForWrite?.(disk.bytes, path) !== false) {
      const source = await this.files.readStaged(sourceCiphertext, sourceBlobId, intent.sourceHash);
      if (isInterruptedWrite(disk.bytes, source, merged)) {
        // The prefix could itself be a user's edit. Preserve it before repairing.
        await this.files.saveRecoveryCopy(intent, intent.mutation.createdAt, disk, reservation);
        if (!await replaceVaultTextIfUnchanged(this.deps.vaultAdapter, path, disk.bytes, merged)) {
          throw new LocalFilesChangedError([path]);
        }
        return true;
      }
    }
    // The write outcome is ambiguous. Leave the current file (or deletion)
    // in place and preserve the complete merge, including the local input.
    await this.files.saveRecoveryCopy(intent, intent.mutation.createdAt, { bytes: merged, hash: mutation.hash }, reservation);
    return false;
  }
}
