import type { RemoteSyncEntryRow, LocalSyncEntryRow, PendingMutationRow, SyncReconcileEntryUpdate } from "../store/records";
import type { MutationIO } from "./local-ports";

export interface Snapshot {
  remoteRevision?: number;
  remoteBlobId?: string | null;
  local?: Pick<LocalSyncEntryRow, "path" | "hash" | "deleted"> | null;
  pending?: Pick<PendingMutationRow, "mutationId" | "op" | "baseRevision" | "baseBlobId" | "hash"> | null;
  intent:
    | { kind: "download"; installedPath: string; revision: number; pendingMutationId: string | null;
        sourceHash?: string; targetHash: string; restorePrevious?: boolean }
    | { kind: "merge"; path: string; revision: number; baseBlobId: string; sourceMutationId: string;
        sourceHash: string; mergedHash: string; installed: boolean; keepSource: boolean; staged: boolean };
}

export interface JournalIO extends MutationIO {
  excluded(path: string): Promise<boolean>;
  saveRemote(): Promise<void>;
  saveUpdate(update: SyncReconcileEntryUpdate): Promise<void>;
  installed(path: string): Promise<void>;
  notify(): Promise<void>;
}

interface RepairIO extends JournalIO {
  backup(path: string): Promise<void>;
  replaceDisk(path: string): Promise<void>;
}

interface WriteBytes {
  previous: Uint8Array;
  received: Uint8Array;
}

export interface DownloadIO extends RepairIO {
  disk(path: string): Promise<string | null>;
  moved(): Promise<boolean>;
  otherOwner(path: string): Promise<boolean>;
  downloadBytes(path: string, restorePrevious: boolean): Promise<WriteBytes & {
    disk: Uint8Array | null;
    readonly compare: boolean;
    desired: boolean;
  }>;
  displace(path: string, restorePrevious: boolean): Promise<void>;
  createDisk(path: string): Promise<void>;
  discardStage(): Promise<void>;
  cache(): Promise<void>;
  clear(): Promise<void>;
}

export interface MergeIO extends RepairIO {
  source(path: string): Promise<string | null>;
  copy(): Promise<boolean>;
  mergeBytes(checkPartial: boolean): Promise<{ disk: null } | (WriteBytes & { disk: Uint8Array })>;
  markInstalled(): Promise<void>;
  commitMerge(): Promise<void>;
}

export interface Journal {
  owners: import("./bindings.js").StateStore;
  pending?: Promise<void>;
  open(): RecoveryIO;
}

export interface RecoveryIO {
  restoreFiles(): Promise<void>;
  intents(): Promise<string[]>;
  reserveReplay(): Promise<void>;
  releaseReplay(): void;
  load(id: string): Promise<{ path: string; localPath?: string; journalId?: string } | null>;
  skipPath(path: string): Promise<boolean>;
  openReplay(): Promise<{ base: RemoteSyncEntryRow; snapshot: Snapshot; io: DownloadIO | MergeIO }>;
  discard(journal: string): Promise<void>;
  remove(id: string): Promise<void>;
}

export interface Destination {
  replace(): Promise<boolean>;
  create(): Promise<boolean>;
  unchanged(expected: string | null): Promise<boolean>;
  write(): Promise<void>;
  cancel(): Promise<void>;
}
