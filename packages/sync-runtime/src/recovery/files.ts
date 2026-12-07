import { decodeBase64 } from "@synch/vault-crypto";
import { encodeUtf8, hashBytes, type HashedBytes } from "../content/content";
import type { ContentReservation } from "../content/content-runtime";
import { readVerifiedCiphertext } from "../content-storage/read";
import { localIO } from "../state/mutation-io";
import type { CopyTarget, JournalIO } from "../wasm/recovery-ports";
import { wasmPath } from "../rules/wasm-path";
import type { RemoteSyncEntryRow, TextMergeIntent } from "../store/records";
import { writeVaultBinaryIfAbsent } from "../vault/vault-writer";
import type { RecoveryDeps, RecoveryStore } from "./contracts";

export function journalBytes(value: string | Uint8Array): Uint8Array {
  return typeof value === "string" ? decodeBase64(value) : value;
}

export function requireDisk(disk: HashedBytes | null): HashedBytes {
  if (!disk) throw new Error("Missing original file during write recovery.");
  return disk;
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
    return readVerifiedCiphertext(this.deps, {
      blobId, expectedHash: hash, hashError: "Interrupted write has an invalid content hash.",
    }, journalBytes(ciphertext));
  }

  async recoveryCopy(
    intent: Pick<TextMergeIntent, "entryId" | "path">, timestamp: number,
    content: HashedBytes, reservation: ContentReservation,
  ): Promise<CopyTarget> {
    const vault = this.deps.vaultAdapter;
    // A replay after a crash must stage the same write.
    const operationId = await hashBytes(encodeUtf8(JSON.stringify([intent.entryId, intent.path, timestamp, content.hash])));
    return {
      path: wasmPath(intent.path), timestamp, hash: content.hash,
      kind: path => this.fileKind(path),
      folder: async path => !vault.statKind || await vault.statKind(path) === "folder",
      fileHash: path => this.readHash(path, reservation),
      write: path => writeVaultBinaryIfAbsent(vault, path, content.bytes, operationId),
      discard: async () => { await vault.discardStagedWrite?.(operationId); },
      saved: conflictPath => this.deps.onConflict?.({
        entryId: intent.entryId, op: "upsert", reason: "local_pending_mutation",
        originalPath: intent.path, conflictPath,
      }),
    };
  }

  writer(store: RecoveryStore, base: RemoteSyncEntryRow): JournalIO & { dispose(): void } {
    return {
      ...localIO(() => this.deps.getRemoteVaultKey(), this.deps.vaultAdapter),
      excluded: path => this.isExcluded(path),
      saveRemote: () => store.applyRemoteState(base),
      saveUpdate: update => store.applyReconcileEntryUpdates([update]),
      installed: path => store.upsertEntry({ ...base, localMtime: null, localSize: null }, path),
      notify: async () => { this.deps.onLocalMutationQueued?.(); },
    };
  }
}
