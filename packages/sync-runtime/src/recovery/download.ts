import { wasmRuntime } from "../wasm/runtime";
import type { DownloadIO, Snapshot } from "../wasm/recovery-ports";
import type { HashedBytes } from "../content/content";
import { downloadSizes } from "../content-storage/sizes";
import { getAvailableConflictCopyPath } from "../conflict/conflict-file";
import { decodeUtf8 } from "../content/content";
import type { ContentReservation } from "../content/content-runtime";
import { readVerifiedCiphertext } from "../content-storage/read";
import { createSyncCryptoContext, encryptSyncBlob } from "../crypto/crypto";
import type { FileTransferLog } from "../diagnostics/file-transfer";
import { LocalFilesChangedError } from "../errors";
import type { JournalBlob, RemoteWriteIntent } from "../store/records";
import {
  renameVaultPath,
  replaceVaultTextIfUnchanged,
  writeVaultBinaryIfAbsent,
  writeVaultBytes,
} from "../vault/vault-writer";
import type { RecoveryDeps, RecoveryStore } from "./contracts";
import { journalBytes, JournalFiles, requireDisk } from "./files";

interface DownloadWrite {
  plan: {
    finalPath: string | null;
    hash: string | null;
    state: { entryId: string; revision: number; updatedAt: number; blobId: string | null };
    existing: { blobId: string | null; hash: string | null } | null;
  };
  bytes: Uint8Array;
  transfer: Pick<FileTransferLog, "run">;
  journalCiphertext?: Uint8Array;
}

interface InstallPlan {
  expectedHash: string | null;
  pendingMutationId: string | null;
  /** Rust decides whether the replaced file is auto-merge text. */
  text: boolean;
  /** The local text a clean merge matched. */
  mergeSource?: string | Uint8Array;
  localPath?: string;
}

export class DownloadRecovery {
  constructor(private readonly deps: RecoveryDeps, private readonly files: JournalFiles) {}

  async install(
    store: RecoveryStore, { plan, bytes, transfer, journalCiphertext }: DownloadWrite,
    { expectedHash, pendingMutationId, text: isText, mergeSource, localPath }: InstallPlan,
    reservation: ContentReservation,
  ): Promise<void> {
    const path = plan.finalPath;
    const { entryId, revision, updatedAt, blobId } = plan.state;
    if (!path || !blobId || !plan.hash) throw new Error("Cannot stage a remote write without content.");
    const { source, text } = await this.captureSource(store, plan, path, expectedHash, isText, reservation);
    // Pull caches the authenticated remote blob for every Markdown file.
    const target: JournalBlob = { blobId, hash: plan.hash };
    if (journalCiphertext) {
      reservation.retain(journalCiphertext.byteLength * 2);
      target.ciphertext = journalCiphertext;
    }
    const journalId = crypto.randomUUID();
    await store.textMerges.put({
      kind: "download", entryId, path, revision, remoteUpdatedAt: updatedAt,
      ...(localPath && localPath !== path ? { localPath } : {}),
      journalId, createdAt: Date.now(), source, target, pendingMutationId,
    });
    const vault = this.deps.vaultAdapter;
    const installed = await transfer.run("write", () => {
      const compare = mergeSource ?? (text && this.canReplaceText(path, text, bytes) ? text : undefined);
      return wasmRuntime().installDownload({
        replace: () => {
          if (compare === undefined) throw new Error("Missing comparison source.");
          return replaceVaultTextIfUnchanged(vault, path, compare, bytes);
        },
        create: () => writeVaultBinaryIfAbsent(vault, path, bytes, journalId),
        unchanged: async expected => {
          try {
            return await this.files.readHash(path, reservation) === expected;
          } catch (error) {
            if (error instanceof LocalFilesChangedError) return false;
            throw error;
          }
        },
        write: async () => { await writeVaultBytes(vault, path, bytes); },
        cancel: () => store.textMerges.remove(entryId),
      }, { expected: expectedHash, compare: compare !== undefined, create: !!vault.writeBytesIfAbsent });
    }, written => written);
    if (!installed) throw new LocalFilesChangedError([path]);
  }

  /** Only a conditional text replacement needs to keep the original plaintext alive. */
  private async captureSource(
    store: RecoveryStore, plan: DownloadWrite["plan"], path: string, expectedHash: string | null,
    isText: boolean, reservation: ContentReservation,
  ): Promise<{ source: JournalBlob | null; text?: Uint8Array }> {
    if (expectedHash === null) return { source: null };
    if (!isText) {
      const vault = this.deps.vaultAdapter;
      if (!await vault.exists(path)) throw new LocalFilesChangedError([path]);
      const size = await vault.getFileSize(path);
      const native = await this.deps.contentRuntime.nativeReader(size);
      if (native) {
        const blobId = crypto.randomUUID();
        const context = createSyncCryptoContext(this.deps.getRemoteVaultKey());
        try {
          reservation.retain(size * 2);
          const sealed = await context.encryptFile(native, path, size, { blobId });
          if (sealed.hash !== expectedHash) throw new LocalFilesChangedError([path]);
          return { source: { blobId, hash: sealed.hash, ciphertext: sealed.encryptedBytes } };
        } finally {
          context.dispose();
        }
      }
    }

    const disk = await this.files.readFile(path, reservation);
    if (disk?.hash !== expectedHash) throw new LocalFilesChangedError([path]);
    const text = isText ? disk.bytes : undefined;
    const oldBlobId = plan.existing?.blobId;
    const cached = oldBlobId && plan.existing?.hash === disk.hash ? await store.getBlob(oldBlobId) : null;
    if (cached?.hash === disk.hash) return { source: { blobId: cached.blobId, hash: disk.hash }, text };
    const blobId = crypto.randomUUID();
    reservation.retain(disk.bytes.byteLength * 4);
    const ciphertext = await encryptSyncBlob(this.deps.getRemoteVaultKey(), disk.bytes, { blobId });
    return { source: { hash: disk.hash, blobId, ciphertext }, text };
  }

  private canReplaceText(path: string, source: Uint8Array, replacement: Uint8Array): boolean {
    return decodeUtf8(replacement) !== null &&
      this.deps.vaultAdapter.canCompareTextForWrite?.(source, path) !== false;
  }

  private async readJournalBlob(
    store: RecoveryStore, blob: JournalBlob, reservation: ContentReservation,
  ): Promise<Uint8Array> {
    if (blob.ciphertext !== undefined) {
      reservation.retain(blob.ciphertext.length * 4);
      return await this.files.readStaged(blob.ciphertext, blob.blobId, blob.hash);
    }
    const cached = await store.getBlob(blob.blobId);
    if (!cached) throw new Error("Cannot recover download: cached content is missing.");
    reservation.retain(downloadSizes(cached.encryptedBytes.byteLength).workingBytes);
    return readVerifiedCiphertext(this.deps, {
      blobId: blob.blobId, expectedHash: blob.hash, hashError: "Cannot recover download: content hash mismatch.",
    }, cached.encryptedBytes);
  }

  open(
    store: RecoveryStore, intent: RemoteWriteIntent, reservation: ContentReservation, snapshot: Snapshot,
  ) {
    const { entryId, target, source } = intent;
    const base = {
      entryId, path: intent.path, revision: intent.revision, blobId: target.blobId,
      hash: target.hash, deleted: false, updatedAt: intent.remoteUpdatedAt,
    };
    let disk: HashedBytes | null = null;
    let replacement: Uint8Array;
    const vault = this.deps.vaultAdapter;
    const io: DownloadIO & { dispose(): void } = {
      ...this.files.writer(store, base),
      disk: async path => {
        disk = await this.files.readFile(path, reservation);
        return disk?.hash ?? null;
      },
      moved: async () => !!intent.displaced && await this.deps.vaultAdapter.exists(intent.displaced.path),
      otherOwner: async path => {
        const owner = await store.getLocalStateByPath(path);
        return !!owner && owner.entryId !== entryId;
      },
      downloadBytes: async (path, restorePrevious) => {
        const desired = restorePrevious ? source : target;
        const received = await this.readJournalBlob(store, target, reservation);
        const previous = source ? await this.readJournalBlob(store, source, reservation) : new Uint8Array();
        replacement = restorePrevious ? previous : received;
        const current = disk;
        // Decode text only after the partial-write check has ruled out an independent edit.
        const canCompare = () => !!(current && desired && this.canReplaceText(path, current.bytes, replacement));
        return { disk: current?.bytes ?? null, previous, received, desired: !!desired, get compare() { return canCompare(); } };
      },
      backupCopy: path => this.files.recoveryCopy({ entryId, path }, intent.createdAt, requireDisk(disk), reservation),
      replaceDisk: async path => {
        if (!await replaceVaultTextIfUnchanged(vault, path, requireDisk(disk).bytes, replacement)) {
          throw new LocalFilesChangedError([path]);
        }
      },
      displace: async (path, restorePrevious) => {
        const backup = await getAvailableConflictCopyPath(vault, path, () => intent.createdAt);
        await store.textMerges.put({ ...intent, displaced: { path: backup, restorePrevious } });
        await renameVaultPath(vault, path, backup);
        this.deps.onConflict?.({
          entryId, op: "upsert", reason: "local_pending_mutation", originalPath: path, conflictPath: backup,
        });
      },
      createDisk: async path => {
        if (!await writeVaultBinaryIfAbsent(vault, path, replacement, intent.journalId)) {
          throw new LocalFilesChangedError([path]);
        }
      },
      discardStage: async () => { await vault.discardStagedWrite?.(intent.journalId); },
      cache: async () => {
        if (target.ciphertext !== undefined) await store.putBlob({
          blobId: target.blobId, hash: target.hash, encryptedBytes: journalBytes(target.ciphertext),
          role: "remote", refEntryId: entryId, cachedAt: Date.now(),
        });
      },
      clear: async () => {
        if (snapshot.pending) await store.clearDirtyEntryByMutationId(snapshot.pending.mutationId);
      },
    };
    return { io, base };
  }
}
