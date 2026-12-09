import { decodeBase64 } from "@synch/vault-crypto";
import type { ContentReservation, SyncContentRuntimeDeps } from "../content/content-runtime";
import { LocalFilesChangedError } from "../errors";
import type { PullConflictEvent } from "../pull-contracts";
import { stateStore } from "../state/coordination";
import type { SyncEntryTables, SyncStore } from "../store/ports";
import type { JournalBlob, PullWriteIntent } from "../store/records";
import type { DeviceFileExclusion, SyncVaultAccess } from "../vault/ports";
import {
  replaceVaultTextIfUnchanged
} from "../vault/vault-writer";
import { vaultContent, vaultWrites } from "./files";
import { operationKeys } from "./keys";

export interface RecoveryDeps extends SyncContentRuntimeDeps {
  vaultAdapter: SyncVaultAccess;
  getRemoteVaultKey: () => Uint8Array;
  isDeviceFileExcluded?: DeviceFileExclusion;
  shouldApplyRemotePath?: (path: string, deleted: boolean) => boolean;
  onLocalMutationQueued?: () => void;
  onConflict?: (event: PullConflictEvent) => void;
}

/** Rust reads and writes entries through the tables. */
export type RecoveryStore = SyncEntryTables & Pick<SyncStore, "textMerges" | "getBlob" | "putBlob">;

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
    const { context, cipher } = operationKeys(() => deps.getRemoteVaultKey());
    const writes = vaultWrites(vault);
    const kind = async (path: string) => vault.statKind ? await vault.statKind(path) : await vault.exists(path) ? "file" : null;
    return {
      cipher,
      tables: store,
      reserveExclusive: () => runtime.reserveExclusive(),
      kind,
      folder: async path => !vault.statKind || await vault.statKind(path) === "folder",
      ...vaultContent(runtime, vault, store),
      async sealFile(path, size, blobId, reservation) {
        const native = await runtime.nativeReader(size);
        if (!native) return null;
        reservation.retain(size * 2);
        return await context().encryptFile(native, path, size, { blobId });
      },
      writeIfAbsent: writes.create,
      createsAtomically: !!vault.writeBytesIfAbsent,
      replaceIfUnchanged: (path, expected, bytes) => replaceVaultTextIfUnchanged(vault, path, expected, bytes),
      write: writes.write,
      rename: writes.rename,
      discardStaged: async operationId => { await vault.discardStagedWrite?.(operationId); },
      restoreFiles: async () => { await vault.recoverInterruptedWrites?.(); },
      excluded: async path => !!(await deps.isDeviceFileExcluded?.(path) ||
        deps.shouldApplyRemotePath?.(path, false) === false || await vault.isExcludedPath?.(path)),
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
      conflict: event => deps.onConflict?.(event),
      queued: () => deps.onLocalMutationQueued?.(),
      changed: paths => new LocalFilesChangedError(paths),
      isChanged: error => error instanceof LocalFilesChangedError,
    };
  }
}

/** A journal without its download ciphertext, which stays binary. */
export interface StoredJournal {
  intent: PullWriteIntent;
  source?: Uint8Array;
  target?: Uint8Array;
}

/** Primitives for write journals. Rust decides and carries out each recovery step. */
export interface RecoveryHost extends ReturnType<typeof vaultContent> {
  /** A fresh handle each call. Rust takes ownership of it. */
  cipher(): import("../bindings.js").SyncCipher;
  readonly tables: SyncEntryTables;
  reserveExclusive(): Promise<ContentReservation>;
  kind(path: string): Promise<"file" | "folder" | null>;
  /** Hosts that cannot tell folders from files report true. */
  folder(path: string): Promise<boolean>;
  /** Hashes and encrypts a large file while streaming it. Null when the host cannot. */
  sealFile(path: string, size: number, blobId: string, reservation: ContentReservation):
    Promise<{ hash: string; encryptedBytes: Uint8Array } | null>;
  writeIfAbsent(path: string, bytes: Uint8Array, operationId: string): Promise<boolean>;
  readonly createsAtomically: boolean;
  replaceIfUnchanged(path: string, expected: Uint8Array, bytes: Uint8Array): Promise<boolean>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  discardStaged(operationId: string): Promise<void>;
  restoreFiles(): Promise<void>;
  excluded(path: string): Promise<boolean>;
  journalIds(): Promise<string[]>;
  journal(id: string): Promise<StoredJournal | null>;
  putJournal(intent: PullWriteIntent, source: Uint8Array | undefined, target: Uint8Array | undefined): Promise<void>;
  removeJournal(id: string): Promise<void>;
  conflict(event: PullConflictEvent): void;
  queued(): void;
  changed(paths: string[]): Error;
  isChanged(error: unknown): boolean;
}

export interface Journal {
  owners: import("../bindings.js").StateStore;
  pending?: Promise<void>;
  open(): RecoveryHost;
}
