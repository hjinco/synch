import type { LocalSyncEntryRow, PendingMutationRow, SyncReconcileEntryUpdate } from "../store/records";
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

export interface DownloadIO extends JournalIO {
  disk(path: string): Promise<string | null>;
  moved(): Promise<boolean>;
  otherOwner(path: string): Promise<boolean>;
  repair(path: string, restorePrevious: boolean, write: "verify-partial" | "replace" | "replace-renamed-source"): Promise<boolean>;
  cache(): Promise<void>;
  clear(): Promise<void>;
}

export interface MergeIO extends JournalIO {
  source(path: string): Promise<string | null>;
  copy(): Promise<boolean>;
  repairMerge(checkPartial: boolean): Promise<boolean>;
  markInstalled(): Promise<void>;
  commitMerge(): Promise<void>;
}
