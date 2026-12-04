import { decodeBase64 } from "@synch/vault-crypto";
import { getAvailableConflictCopyPath } from "../conflict/conflict-file";
import { isAutoMergeTextPath } from "../conflict/text-merge-policy";
import { encodeUtf8, hashBytes, type HashedBytes } from "../content/content";
import type { ContentReservation } from "../content/content-runtime";
import { createSyncCryptoContext, decryptSyncBlob } from "../crypto/crypto";
import { buildLocalMutation } from "../state/mutation/build";
import type { RemoteSyncEntryRow, TextMergeIntent } from "../store/records";
import { writeVaultBinaryIfAbsent } from "../vault/vault-writer";
import type { RecoveryDeps, RecoveryStore } from "./contracts";

/** A write may truncate the destination first, or overwrite a prefix in-place. */
export function isInterruptedWrite(disk: Uint8Array, source: Uint8Array, merged: Uint8Array): boolean {
  let prefix = 0;
  while (prefix < disk.length && prefix < merged.length && disk[prefix] === merged[prefix]) prefix++;
  if (prefix === disk.length) return disk.length < merged.length;
  if (!prefix || disk.length !== source.length) return false;
  return disk.subarray(prefix).every((value, index) => value === source[prefix + index]);
}

export function journalBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? decodeBase64(value) : value;
}

export class JournalFiles {
  constructor(private readonly deps: RecoveryDeps) {}

  async isExcluded(path: string): Promise<boolean> {
    return !!(await this.deps.isDeviceFileExcluded?.(path) ||
      this.deps.shouldApplyRemotePath?.(path, false) === false ||
      await this.deps.vaultAdapter.isExcludedPath?.(path));
  }

  private async fileKind(path: string): Promise<"file" | "folder" | null> {
    const vault = this.deps.vaultAdapter;
    if (vault.statKind) return await vault.statKind(path);
    return await vault.exists(path) ? "file" : null;
  }

  private async readExisting<T>(path: string, read: (size: number, bytes: () => Promise<Uint8Array>) => Promise<T>): Promise<T | null> {
    const vault = this.deps.vaultAdapter;
    if (await this.fileKind(path) !== "file") return null;
    try {
      return await read(await vault.getFileSize(path), () => vault.readBytes(path));
    } catch (error) {
      if (await this.fileKind(path) !== "file") return null;
      throw error;
    }
  }

  readFile(path: string, reservation: ContentReservation): Promise<HashedBytes | null> {
    return this.readExisting(path, (size, read) => this.deps.contentRuntime.readAndHash(size, read, reservation));
  }

  readHash(path: string, reservation: ContentReservation): Promise<string | null> {
    return this.readExisting(path, (size, read) => this.deps.contentRuntime.hashFile(path, size, read, reservation));
  }

  async readStaged(ciphertext: string | Uint8Array, blobId: string, hash: string): Promise<Uint8Array> {
    const bytes = await decryptSyncBlob(this.deps.getRemoteVaultKey(), journalBytes(ciphertext), { blobId });
    const result = await this.deps.contentRuntime.hashAndReturnBytes(bytes);
    if (result.hash !== hash) throw new Error("Interrupted write has an invalid content hash.");
    return result.bytes;
  }

  async saveRecoveryCopy(
    intent: Pick<TextMergeIntent, "entryId" | "path">, timestamp: number,
    content: HashedBytes, reservation: ContentReservation,
  ): Promise<boolean> {
    const parts = intent.path.split("/");
    const name = parts.pop()!;
    // A parent folder may itself have been removed or replaced by a file.
    const vault = this.deps.vaultAdapter;
    while (parts.length && vault.statKind && await vault.statKind(parts.join("/")) !== "folder") parts.pop();
    const copyBeside = [...parts, name].join("/");
    const operationId = await hashBytes(encodeUtf8(JSON.stringify([intent.entryId, intent.path, timestamp, content.hash])));
    for (;;) {
      let alreadySaved = false;
      const conflictPath = await getAvailableConflictCopyPath({
        exists: async (candidate) => {
          const kind = await this.fileKind(candidate);
          if (kind !== "file") return kind !== null;
          alreadySaved = await this.readHash(candidate, reservation) === content.hash;
          return !alreadySaved;
        },
      }, copyBeside, () => timestamp);
      if (alreadySaved) {
        await vault.discardStagedWrite?.(operationId);
        return false;
      }
      if (!await writeVaultBinaryIfAbsent(vault, conflictPath, content.bytes, operationId)) continue;
      this.deps.onConflict?.({
        entryId: intent.entryId, op: "upsert", reason: "local_pending_mutation",
        originalPath: intent.path, conflictPath,
      });
      return true;
    }
  }

  async rebaseDisk(
    store: RecoveryStore, base: RemoteSyncEntryRow, path: string, hash: string | null,
  ): Promise<void> {
    const { entryId } = base;
    // Preserve the incoming remote base even if the application stopped before
    // the DB commit. A later edit/delete must never conflict with this same base.
    await store.applyRemoteState(base);
    const metadataCrypto = createSyncCryptoContext(this.deps.getRemoteVaultKey());
    try {
      const dirty = await buildLocalMutation({ entryId, path, base, hash, metadataCrypto });
      await store.applyReconcileEntryUpdates([{
        entryId, dirty, requireBaseBlob: hash !== null && isAutoMergeTextPath(path),
        local: {
          entryId, path: hash === null ? null : path, hash, blobId: dirty.blobId,
          deleted: hash === null, updatedAt: dirty.createdAt, localMtime: null, localSize: null,
        },
      }]);
    } finally {
      metadataCrypto.dispose();
    }
  }
}
