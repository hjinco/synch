import { wasmRuntime } from "../wasm/runtime";
import type { MergeIO } from "../wasm/recovery-ports";
import type { HashedBytes } from "../content/content";
import type { ContentReservation } from "../content/content-runtime";
import { LocalFilesChangedError } from "../errors";
import type { TextMergeIntent } from "../store/records";
import { replaceVaultTextIfUnchanged } from "../vault/vault-writer";
import type { RecoveryDeps, RecoveryStore } from "./contracts";
import { JournalFiles, requireDisk } from "./files";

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

  async preserveMergeBesideSource(
    store: RecoveryStore, intent: TextMergeIntent, merged: HashedBytes, reservation: ContentReservation,
  ) {
    const { io, base } = this.open(store, intent, reservation, merged);
    try {
      return await wasmRuntime().preserveMerge(io, base, intent.path, merged.hash);
    } finally {
      io.dispose();
    }
  }

  open(store: RecoveryStore, intent: TextMergeIntent, reservation: ContentReservation, prepared?: HashedBytes) {
    const { entryId, mutation, staged } = intent;
    let disk: HashedBytes | null = null;
    let merged = prepared;
    const readMerged = async () => {
      if (merged) return merged;
      if (!staged) throw new Error("Missing staged merge");
      const bytes = await this.files.readStaged(staged.mergedCiphertext, mutation.blobId, mutation.hash);
      merged = { bytes, hash: mutation.hash };
      return merged;
    };
    const base = mergeRemoteState(intent);
    const io: MergeIO & { dispose(): void } = {
      ...this.files.writer(store, base),
      source: async path => {
        const owner = await store.getLocalStateByPath(path);
        disk = owner && owner.entryId !== entryId ? null : await this.files.readFile(path, reservation);
        return disk?.hash ?? null;
      },
      copy: async () => this.files.saveRecoveryCopy(intent, mutation.createdAt, await readMerged(), reservation),
      mergeBytes: async check => {
        if (!staged) throw new Error("Missing staged merge");
        reservation.retain((staged.sourceCiphertext.length + staged.mergedCiphertext.length) * 4);
        const received = (await readMerged()).bytes;
        if (!check || !disk || this.deps.vaultAdapter.canCompareTextForWrite?.(disk.bytes, intent.path) === false) {
          return { disk: null };
        }
        const previous = await this.files.readStaged(staged.sourceCiphertext, staged.sourceBlobId, intent.sourceHash);
        return { disk: disk.bytes, previous, received };
      },
      backup: async () => {
        await this.files.saveRecoveryCopy(intent, mutation.createdAt, requireDisk(disk), reservation);
      },
      replaceDisk: async path => {
        const replacement = (await readMerged()).bytes;
        if (!await replaceVaultTextIfUnchanged(this.deps.vaultAdapter, path, requireDisk(disk).bytes, replacement)) {
          throw new LocalFilesChangedError([path]);
        }
      },
      markInstalled: () => store.textMerges.put({ ...intent, installed: true }),
      commitMerge: () => commitTextMerge(store, intent),
    };
    return { io, base };
  }
}
