import { decodeBase64 } from "@synch/vault-crypto";
import { createSyncCryptoContext, type SyncCryptoContext } from "../crypto/crypto";
import { LocalFilesChangedError } from "../errors";
import { stateStore } from "../state/coordination";
import type { JournalBlob } from "../store/records";
import {
  renameVaultPath, replaceVaultTextIfUnchanged, writeVaultBinaryIfAbsent, writeVaultBytes,
} from "../vault/vault-writer";
import type { Journal, RecoveryHost } from "../wasm/recovery-ports";
import type { RecoveryDeps, RecoveryStore } from "./contracts";

/** Older journals and JSON stores hold Base64. Structured stores hold binary. */
function binary(value: string | Uint8Array | undefined): Uint8Array | undefined {
  return typeof value === "string" ? decodeBase64(value) : value;
}

function bare({ ciphertext: _, ...blob }: JournalBlob): JournalBlob {
  return blob;
}

/** One journal per store. Rust replays it and pull writes through it. */
export class WriteRecovery {
  private readonly journals = new WeakMap<RecoveryStore, Journal>();

  constructor(private readonly deps: RecoveryDeps) {}

  invalidate(store: RecoveryStore): void {
    this.journals.delete(store);
  }

  journal(store: RecoveryStore): Journal {
    let journal = this.journals.get(store);
    if (!journal) {
      journal = { owners: stateStore(store), open: () => this.host(store) };
      this.journals.set(store, journal);
    }
    return journal;
  }

  host(store: RecoveryStore): RecoveryHost {
    const { deps } = this;
    const vault = deps.vaultAdapter;
    const runtime = deps.contentRuntime;
    let keys: SyncCryptoContext | undefined;
    const context = () => keys ??= createSyncCryptoContext(deps.getRemoteVaultKey());
    const kind = async (path: string) => vault.statKind ? await vault.statKind(path) : await vault.exists(path) ? "file" : null;
    return {
      cipher: () => context().share(),
      tables: store,
      reserveExclusive: () => runtime.reserveExclusive(),
      kind,
      folder: async path => !vault.statKind || await vault.statKind(path) === "folder",
      exists: path => vault.exists(path),
      size: path => vault.getFileSize(path),
      read: path => vault.readBytes(path),
      hashFile: (path, size, reservation) => runtime.hashFile(path, size, () => vault.readBytes(path), reservation),
      hash: bytes => runtime.hashAndReturnBytes(bytes),
      async sealFile(path, size, blobId, reservation) {
        const native = await runtime.nativeReader(size);
        if (!native) return null;
        reservation.retain(size * 2);
        return await context().encryptFile(native, path, size, { blobId });
      },
      writeIfAbsent: (path, bytes, operationId) => writeVaultBinaryIfAbsent(vault, path, bytes, operationId),
      createsAtomically: !!vault.writeBytesIfAbsent,
      replaceIfUnchanged: (path, expected, bytes) => replaceVaultTextIfUnchanged(vault, path, expected, bytes),
      write: (path, bytes) => writeVaultBytes(vault, path, bytes),
      rename: (from, to) => renameVaultPath(vault, from, to),
      discardStaged: async operationId => { await vault.discardStagedWrite?.(operationId); },
      restoreFiles: async () => { await vault.recoverInterruptedWrites?.(); },
      excluded: async path => !!(await deps.isDeviceFileExcluded?.(path) ||
        deps.shouldApplyRemotePath?.(path, false) === false || await vault.isExcludedPath?.(path)),
      comparable: (text, path) => vault.canCompareTextForWrite?.(text, path) !== false,
      journalIds: () => store.textMerges.listEntryIds(),
      async journal(id) {
        const intent = await store.textMerges.get(id);
        if (!intent) return null;
        if (intent.kind !== "download") return { intent };
        return {
          intent: { ...intent, source: intent.source && bare(intent.source), target: bare(intent.target) },
          source: binary(intent.source?.ciphertext),
          target: binary(intent.target.ciphertext),
        };
      },
      async putJournal(intent, source, target) {
        if (intent.kind !== "download") return await store.textMerges.put(intent);
        const attach = (blob: JournalBlob, ciphertext: Uint8Array | undefined) =>
          ciphertext ? { ...blob, ciphertext } : blob;
        await store.textMerges.put({
          ...intent, source: intent.source && attach(intent.source, source), target: attach(intent.target, target),
        });
      },
      removeJournal: id => store.textMerges.remove(id),
      cached: blobId => store.getBlob(blobId),
      cache: blob => store.putBlob(blob),
      conflict: event => deps.onConflict?.(event),
      queued: () => deps.onLocalMutationQueued?.(),
      uuid: () => crypto.randomUUID(),
      now: () => Date.now(),
      changed: paths => new LocalFilesChangedError(paths),
      isChanged: error => error instanceof LocalFilesChangedError,
    };
  }
}
