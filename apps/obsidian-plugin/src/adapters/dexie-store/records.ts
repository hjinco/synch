import type { SyncProgressCounts } from "@synch/sync-runtime/store";

export type {
  BlobRecord,
  EntryRecord,
  PendingMutationOp,
  PendingMutationStatus,
} from "@synch/sync-runtime/store";

export interface MetadataRecord {
  id: string;
  remoteVaultId: string | null;
  lastPulledCursor: number;
  progressSnapshotVersion?: number;
  progress?: SyncProgressCounts;
  // Version 1 and unversioned counters used by earlier plugins.
  progressCompletedEntries?: number;
  progressTotalEntries?: number;
}
