import type { HashedBytes } from "../content/content";
import type { ContentReservation } from "../content/content-runtime";
import { LocalFilesChangedError } from "../state/concurrency/local-files-changed";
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

  /** False leaves the journal parked until the destination can be inspected. */
  async recover(
    store: RecoveryStore, intent: TextMergeIntent, reservation: ContentReservation,
  ): Promise<boolean> {
    const { entryId, path, mutation } = intent;
    const state = await store.getEntryStateById(entryId);
    const pending = state?.dirty;
    if (!pending || pending.baseRevision > mutation.baseRevision ||
        (state.remote?.revision ?? 0) > mutation.baseRevision) return true;
    const installed = intent.installed ||
      (state.remote?.revision === mutation.baseRevision && state.remote.blobId === mutation.baseBlobId);
    // A watcher can replace the old mutation with an edit or rename. Keep its
    // current destination separate from the incoming revision's original path.
    const localPath = pending.op === "upsert" ? state.local?.path ?? path : path;
    if (localPath !== path && await this.files.isExcluded(localPath)) return false;
    const owner = await store.getLocalStateByPath(localPath);
    const disk = owner && owner.entryId !== entryId ? null : await this.files.readFile(localPath, reservation);
    const diskHash = disk?.hash ?? null;
    // If cleanup alone failed, keep the already queued follow-up's identity.
    if (installed && pending.baseRevision === mutation.baseRevision && pending.baseBlobId === mutation.baseBlobId &&
        pending.hash === diskHash && state.local?.hash === diskHash &&
        state.local.deleted === !disk && state.local.path === (disk ? localPath : null) &&
        state.remote?.revision === mutation.baseRevision) return true;
    if (intent.keepSource && intent.staged) {
      const bytes = await this.files.readStaged(intent.staged.mergedCiphertext, mutation.blobId, mutation.hash);
      await this.preserveMergeBesideSource(store, intent, { bytes, hash: mutation.hash }, reservation, localPath);
    } else if (localPath === path && disk?.hash === mutation.hash) {
      await commitTextMerge(store, intent);
    } else if (localPath === path && !installed && pending.mutationId === intent.sourceMutationId &&
        disk?.hash === intent.sourceHash) {
      // The original file and upload are intact. The incoming revision will replay.
      return true;
    } else {
      const possiblyPartial = localPath === path && diskHash !== intent.sourceHash ? disk : null;
      const repaired = !installed && intent.staged && diskHash !== mutation.hash &&
        await this.recoverInterruptedWrite(intent, intent.staged, possiblyPartial, reservation);
      if (repaired) {
        await store.textMerges.put({ ...intent, installed: true });
        await commitTextMerge(store, intent);
      } else {
        await this.files.rebaseDisk(store, mergeRemoteState(intent), localPath, diskHash);
      }
    }
    this.deps.onLocalMutationQueued?.();
    return true;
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

  async preserveMergeBesideSource(
    store: RecoveryStore, intent: TextMergeIntent,
    merged: HashedBytes, reservation: ContentReservation, localPath = intent.path,
  ): Promise<boolean> {
    // The host cannot compare the source without losing byte identity. Keep it
    // in place, including any newer save, and make the clean merge available separately.
    const base = mergeRemoteState(intent);
    const owner = await store.getLocalStateByPath(localPath);
    const readSource = async () => owner && owner.entryId !== intent.entryId ? null :
      await this.files.readFile(localPath, reservation);
    const disk = await readSource();
    const needsCopy = disk?.hash !== merged.hash;
    const copied = needsCopy && await this.files.saveRecoveryCopy(intent, intent.mutation.createdAt, merged, reservation);
    const latest = needsCopy ? await readSource() : disk;
    if (localPath === base.path && latest && latest.hash === base.hash) {
      await store.upsertEntry({ ...base, localMtime: null, localSize: null });
    } else {
      await this.files.rebaseDisk(store, base, localPath, latest?.hash ?? null);
    }
    return copied;
  }

}
