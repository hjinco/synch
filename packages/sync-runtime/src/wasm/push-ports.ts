import type { LocalFileStat, SyncedEntryMetadata } from "../entries";
import type {
  CachedSyncBlobRow, LocalSyncEntryRow, PendingMutationRow,
} from "../store/records";
import type { MutationIO } from "./local-ports";

type CommitPayload = Pick<PendingMutationRow, "mutationId" | "entryId" | "op" | "baseRevision" | "blobId" | "encryptedMetadata">;
type TooLarge = { kind: "tooLarge"; storedBytes: number };
interface Upload {
  cached(): boolean;
  verify(encrypt: boolean): Promise<{ kind: "ready" } | TooLarge |
    { kind: "changed"; hash: string; sizes: { storedBytes: number; plaintextBytes: number } }>;
  upload(): Promise<{ kind: "ready" | "quota" } | TooLarge>;
  finish(retain: boolean): void;
}

// F stays in JS. Each invocation supplies the same handle back to the adapter.
export interface PushIO<F extends { mutation: PendingMutationRow } = { mutation: PendingMutationRow }> {
  readonly writer: MutationIO;
  readonly store: Pick<import("../store/ports").SyncStore,
    "readPushEntries" | "commitPushEntries" | "getDirtyEntryMutation" | "updateDirtyEntry" |
    "getLocalStateById" | "getRemoteStateById" | "getEntryById" | "clearLocalState" |
    "clearDirtyEntryByMutationId" | "applyReconcileEntryUpdates">;
  readonly vaultId: string;
  readonly owners: import("./bindings.js").StateStore;
  readonly crypto: Pick<import("../crypto/crypto").SyncCryptoContext, "encryptMetadata" | "decryptMetadata">;
  interrupted(): boolean;
  memoryWaiting(): boolean;
  deferred(id: string): Promise<boolean>;
  pending(id: string): Promise<F | null>;
  page(ids: string[], limit: number): Promise<{ files: F[]; deferred: string[] }>;
  timer(ms: number): Promise<void>;
  cancel(): void;
  reconcile(): Promise<void>;
  checkpoint(cursor: number): Promise<void>;
  stalled(): Error;
  readonly checkHidden: boolean;
  device(path: string): boolean;
  excluded(path: string): Promise<boolean>;
  hidden(path: string): Promise<boolean>;
  same(a: string, b: string): Promise<boolean>;
  open(file: F): Promise<SyncedEntryMetadata>;
  size(file: F): Promise<[LocalFileStat, number] | null>;
  reserve(file: F): Promise<Upload>;
  failed(file: F, reason: string): void;
  release(file: F): void;
  startCommit(files: F[]): Promise<void>;
  lookup(path: string): Promise<{ present: boolean; owner: LocalSyncEntryRow | null }>;
  authorize(files: F[]): CommitPayload[];
  send(payload: CommitPayload[]): Promise<{ mutationId: string; entryId: string; status: string }[]>;
  forget(id: string): void;
  endTransfer(file: F, accepted: boolean): void;
  complete(file: F, revision: number | null): void;
  mergeBase(file: F, at: number): CachedSyncBlobRow | null;
  rejected(index: number): Error;
  copy(path: string): Promise<string>;
  conflict(id: string, op: PendingMutationRow["op"], path: string, copy: string | null): void;
  progress(): Promise<void>;
}

export type StalePushMutation = Pick<PendingMutationRow, "entryId" | "baseRevision">;

export interface PushPendingMutationsResult {
  cursor: number;
  mutationsPushed: number;
  mutationsRequeued: number;
  filesCreatedOrUpdated: number;
  filesDeleted: number;
  conflictsCreated: number;
  shouldPullAfterPush: boolean;
  hasMore: boolean;
  staleMutations?: StalePushMutation[];
  stopReason?: "storage_quota_exceeded";
}

export interface PushSummary {
  blocked: boolean;
  result: PushPendingMutationsResult;
}
