import type { SyncCryptoContext } from "../crypto/crypto";
import type { LocalFileStat } from "../entries";
import type { SyncPushAcceptanceStore } from "../store/ports";
import type {
  AcceptedPushMutationRow, SyncReconcileEntryUpdate, LocalSyncEntryRow, PendingMutationRow, RemoteSyncEntryRow,
} from "../store/records";

type Header = Pick<PendingMutationRow,
  "mutationId" | "entryId" | "op" | "baseRevision" | "blobId" | "baseBlobId" | "hash" | "baseHash">;
type Apply = (store: SyncPushAcceptanceStore, crypto: Pick<SyncCryptoContext, "encryptMetadata" | "decryptMetadata">,
  rows: AcceptedPushMutationRow[]) => Promise<void>;
type Replace = (io: import("./local-ports").MutationIO, input: {
  mutation: Header; remote: RemoteSyncEntryRow | null; storedBytes: number; limit: number;
  entryId: string; path: string; localPath: string; previous: LocalSyncEntryRow | null; hash: string; plaintextBytes: number;
}) => Promise<SyncReconcileEntryUpdate & { dirty: PendingMutationRow }>;
type Verify = (current: boolean, present: boolean, differentOwner: boolean) => "restored" | "superseded" | undefined;
export type Deferral = "restored" | "superseded" | "excluded" | null;

// F stays in JS. Each invocation supplies the same handle back to the adapter.
export interface PushIO<F> {
  interrupted(): boolean;
  memoryWaiting(): boolean;
  read(priority: boolean, ids: string[], limit: number): Promise<{ files: F[]; deferred: string[] }>;
  timer(ms: number): Promise<void>;
  cancel(): void;
  reconcile(restored: F[]): Promise<boolean>;
  checkpoint(cursor: number): Promise<void>;
  stalled(): Error;
  open(file: F): Promise<{ kind: "deferred" | "retry" } | (Header & { kind: "inspect"; path: string; metadataHash: string | null })>;
  size(file: F): Promise<[{ path: string; hash: string | null; stat: LocalFileStat; local: LocalSyncEntryRow | null }, number] | null>;
  block(file: F, storedBytes: number | null): Promise<void>;
  stage(file: F, reuse: boolean, retain: boolean, replace: Replace): Promise<{ kind: "ready" | "retry" | "blocked" | "quota" } | { kind: "tooLarge"; storedBytes: number }>;
  failed(file: F, reason: string): void;
  release(file: F): void;
  verify(files: F[], check: Verify): Promise<Deferral[]>;
  send(files: F[]): Promise<{ mutationId: string; entryId: string; status: string }[]>;
  forget(id: string): void;
  endTransfer(file: F, accepted: boolean): void;
  complete(file: F, revision: number | null): void;
  persist(files: F[], revisions: number[], apply: Apply): Promise<void>;
  repair(file: F, index: number, action: "replace" | "copy" | "clear" | "fail"): Promise<boolean>;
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
