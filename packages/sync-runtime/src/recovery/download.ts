import type { RecoveryRun } from "../wasm/bindings.js";
import { choice, flag, record } from "../wasm/values";
import { isAutoMergeTextPath } from "../rules/text-merge-policy";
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
import { isInterruptedWrite, journalBytes, JournalFiles } from "./files";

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

export class DownloadRecovery {
  constructor(private readonly deps: RecoveryDeps, private readonly files: JournalFiles) {}

  async install(
    store: RecoveryStore, { plan, bytes, transfer, journalCiphertext }: DownloadWrite,
    expectedHash: string | null, pendingMutationId: string | null, reservation: ContentReservation,
    mergeSource?: string, localPath?: string,
  ): Promise<void> {
    const path = plan.finalPath;
    const { entryId, revision, updatedAt, blobId } = plan.state;
    if (!path || !blobId || !plan.hash) throw new Error("Cannot stage a remote write without content.");
    const { source, text } = await this.captureSource(store, plan, path, expectedHash, reservation);
    // PullBlobPreparer caches the authenticated remote blob for every Markdown file.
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
    const installed = await transfer.run("write", async () => {
      if (mergeSource !== undefined) return await replaceVaultTextIfUnchanged(vault, path, mergeSource, bytes);
      if (!source && vault.writeBytesIfAbsent) return await writeVaultBinaryIfAbsent(vault, path, bytes, journalId);
      if (text && this.canReplaceText(path, text, bytes)) {
        return await replaceVaultTextIfUnchanged(vault, path, text, bytes);
      }
      // Check again after persisting the journal; editors do not hold sync's state lock.
      try {
        if (await this.files.readHash(path, reservation) !== expectedHash) return false;
      } catch (error) {
        // No write has started. Discard this intent before replanning the changed file.
        if (error instanceof LocalFilesChangedError) return false;
        throw error;
      }
      await writeVaultBytes(vault, path, bytes);
      return true;
    }, (written) => written);
    if (!installed) {
      await store.textMerges.remove(entryId);
      throw new LocalFilesChangedError([path]);
    }
  }

  /** Only a conditional text replacement needs to keep the original plaintext alive. */
  private async captureSource(
    store: RecoveryStore, plan: DownloadWrite["plan"], path: string, expectedHash: string | null,
    reservation: ContentReservation,
  ): Promise<{ source: JournalBlob | null; text?: Uint8Array }> {
    if (expectedHash === null) return { source: null };
    if (!isAutoMergeTextPath(path)) {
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
    const text = isAutoMergeTextPath(path) ? disk.bytes : undefined;
    const oldBlobId = plan.existing?.blobId;
    const cached = oldBlobId && plan.existing?.hash === disk.hash ? await store.getBlob(oldBlobId) : null;
    if (cached?.hash === disk.hash) return { source: { blobId: cached.blobId, hash: disk.hash }, text };
    const blobId = crypto.randomUUID();
    reservation.retain(disk.bytes.byteLength * 4);
    const ciphertext = await encryptSyncBlob(this.deps.getRemoteVaultKey(), disk.bytes, { blobId });
    return { source: { hash: disk.hash, blobId, ciphertext }, text };
  }

  private canReplaceText(path: string, source: Uint8Array, replacement: Uint8Array): boolean {
    return isAutoMergeTextPath(path) && decodeUtf8(replacement) !== null &&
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

  async recover(
    store: RecoveryStore, intent: RemoteWriteIntent, reservation: ContentReservation,
    run: RecoveryRun, path: string, dirtyMutationId: string | undefined,
  ): Promise<void> {
    const { entryId, target, source } = intent;
    const disk = await this.files.readFile(path, reservation);
    const moved = !!intent.displaced && await this.deps.vaultAdapter.exists(intent.displaced.path);
    let plan = record(JSON.parse(run.download(disk?.hash, moved)));
    if (plan.kind === "done") return;
    if (plan.kind === "readOwner") {
      const owner = await store.getLocalStateByPath(path);
      plan = record(JSON.parse(run.download(disk?.hash, moved, !!owner && owner.entryId !== entryId)));
    }
    if (plan.kind !== "install") throw new Error("Invalid download recovery plan");
    const restorePrevious = flag(plan.restorePrevious);
    const write = choice(plan.write, "none", "verify-partial", "replace", "replace-renamed-source");
    const after = choice(plan.after, "done", "rebase", "commit");
    const desired = restorePrevious ? source : target;
    if (write !== "none") {
      const received = await this.readJournalBlob(store, target, reservation);
      const previous = source ? await this.readJournalBlob(store, source, reservation) : new Uint8Array();
      if (write === "verify-partial" && (!disk || !isInterruptedWrite(disk.bytes, previous, received))) {
        // An independent save remains in place for normal reconciliation.
        return;
      }
      const replacement = restorePrevious ? previous : received;
      const vault = this.deps.vaultAdapter;
      if (disk && desired && this.canReplaceText(path, disk.bytes, replacement)) {
        if (write !== "replace-renamed-source") await this.files.saveRecoveryCopy({ entryId, path }, intent.createdAt, disk, reservation);
        if (!await replaceVaultTextIfUnchanged(vault, path, disk.bytes, replacement)) {
          throw new LocalFilesChangedError([path]);
        }
      } else {
        if (disk) {
          const backup = await getAvailableConflictCopyPath(vault, path, () => intent.createdAt);
          await store.textMerges.put({ ...intent, displaced: { path: backup, restorePrevious } });
          // Rename preserves even a new save between inspecting the source and moving it.
          await renameVaultPath(vault, path, backup);
          this.deps.onConflict?.({
            entryId, op: "upsert", reason: "local_pending_mutation", originalPath: path, conflictPath: backup,
          });
        }
        if (desired && !await writeVaultBinaryIfAbsent(vault, path, replacement, intent.journalId)) {
          throw new LocalFilesChangedError([path]);
        }
        await vault.discardStagedWrite?.(intent.journalId);
      }
    }
    if (after === "done") return;
    const base = {
      entryId, path: intent.path, revision: intent.revision, blobId: target.blobId,
      hash: target.hash, deleted: false, updatedAt: intent.remoteUpdatedAt,
    };
    if (after === "rebase") {
      // The rename watcher can run before recovery. Keep this entry's identity
      // but upload the repaired bytes at its new path, based on the incoming revision.
      if (isAutoMergeTextPath(path) && target.ciphertext !== undefined) {
        await store.putBlob({
          blobId: target.blobId, hash: target.hash, encryptedBytes: journalBytes(target.ciphertext),
          role: "remote", refEntryId: entryId, cachedAt: Date.now(),
        });
      }
      await this.files.rebaseDisk(store, base, path, target.hash);
      this.deps.onLocalMutationQueued?.();
      return;
    }
    await store.upsertEntry({ ...base, localMtime: null, localSize: null }, path);
    if (dirtyMutationId !== undefined) await store.clearDirtyEntryByMutationId(dirtyMutationId);
  }
}
