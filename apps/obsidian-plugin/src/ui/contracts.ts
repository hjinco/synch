import type { BillingStatus } from "@synch/sync-client/billing";
import type {
  DeletedEntryPageCursor,
  EntryVersion,
  EntryVersionPageCursor,
  SyncDeletedEntry,
  SyncEntryVersionPreview,
  SyncEntryVersionsPage,
} from "@synch/sync-runtime";

/**
 * Obsidian's undocumented settings-modal API, present on `App` at runtime.
 * Kept optional so callers degrade gracefully if Obsidian changes it.
 */
export interface ObsidianSettingsApi {
  open(): void;
  openTabById(id: string): void;
}

export interface AppWithSettings {
  setting?: ObsidianSettingsApi;
}

export type { SynchDisplaySyncState as SynchSyncState } from "../i18n/sync-status";

export interface TraceExport {
  bytes: Uint8Array;
  sessions: number;
  gaps: number;
  startupOnly: boolean;
  memoryOnly: boolean;
  current(): boolean;
  mayShare(): Promise<boolean>;
}

export interface SyncLogRow {
  position: string;
  event: string;
  context?: string;
  details: { session: string; event?: unknown };
}

export interface SynchSyncLogs {
  generation?: number;
  degraded?: boolean;
  partial?: boolean;
  startupOnly?: boolean;
  records: readonly SyncLogRow[];
}

export type { StorageDisplayState as SynchStorageDisplayState } from "../adapters/storage-warning";
export type {
  SyncBlockedSyncFile as SynchBlockedSyncFile,
  SyncStorageStatus as SynchStorageStatus,
} from "@synch/sync-runtime";

export type SynchCommunityPluginUpdateStatus =
  | {
      state: "idle" | "checking";
      currentVersion: string;
    }
  | {
      state: "up_to_date";
      currentVersion: string;
      latestVersion: string;
    }
  | {
      state: "update_available";
      currentVersion: string;
      latestVersion: string;
    }
  | {
      state: "failed";
      currentVersion: string;
      error: string;
    };

export type SynchServerCompatibilityStatus =
  | { state: "idle" }
  | {
      state: "update_required" | "server_update_required" | "server_update_recommended" | "sync_unavailable";
      currentVersion: string;
      message: string;
    };

export type SynchSubscriptionStatus =
  | { state: "idle" | "checking" }
  | ({ state: "loaded" } & BillingStatus)
  | { state: "failed"; error: string };

export type {
  SyncDeletedEntriesRestoreResult as SynchDeletedFilesRestoreResult,
  SyncDeletedEntriesPurgeResult as SynchDeletedFilesPurgeResult,
} from "@synch/sync-runtime";
export type SynchDeletedFile = SyncDeletedEntry;
export type SynchDeletedFileCursor = DeletedEntryPageCursor;

export interface SynchDeletedFilesPage {
  files: SynchDeletedFile[];
  hasMore: boolean;
  nextBefore: SynchDeletedFileCursor | null;
}

export type SynchEntryVersionCursor = EntryVersionPageCursor;

export interface SynchEntryVersion extends Pick<EntryVersion, "versionId" | "op" | "reason" | "capturedAt"> {
  encryptedSizeBytes?: number;
}

export interface SynchEntryVersionsPage extends Omit<SyncEntryVersionsPage, "versions"> {
  versions: SynchEntryVersion[];
}

export type SynchVersionPreview =
  | (Extract<SyncEntryVersionPreview, { status: "text" }> & { currentText?: string })
  | Exclude<SyncEntryVersionPreview, { status: "text" }>;

/**
 * One `.sync-conflict-<timestamp>` copy found in the vault, paired with the file
 * it was made from.
 *
 * The copy is the conflict record: it holds the content sync could not merge.
 * `originalPath` is derived from the copy's name and may point at a file that no
 * longer exists, so the UI must handle a missing original.
 */
export interface SynchConflictFile {
  /** Vault path of the `.sync-conflict-*` copy. */
  copyPath: string;
  /** Vault path the copy was made from, recovered from the copy's name. */
  originalPath: string;
  /** Copy file size in bytes, for showing which side is larger. */
  copySize: number;
  /** Original file size in bytes, or null when the original is missing. */
  originalSize: number | null;
  /** True when the original still exists in the vault. */
  originalExists: boolean;
  /** Last-modified time of the copy, used as the detection time. */
  modifiedAt: number;
}
