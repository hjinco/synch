import type { SyncProgressCounts } from "../store/records";

export type SyncDiagnosticSource =
  | "startup"
  | "manual"
  | "periodic"
  | "snapshot_retry"
  | "local_change"
  | "reconnect";

export type SyncFailurePhase =
  | "store_initialization"
  | "auto_sync_initialization"
  | "auto_sync_resume"
  | "auto_sync"
  | "reconcile"
  | "sync_event_handling"
  | "file_rule_update"
  | "local_state_reset"
  | "hidden_folder_scan";

export type SyncDiagnosticConnectionState = "connecting" | "live" | "reconnecting";

export type SyncDiagnosticErrorClassification =
  | "offline"
  | "remote_vault_unavailable"
  | "storage_quota_exceeded"
  | "unexpected";

export type SyncDiagnosticFileOperation = "create" | "modify" | "rename" | "delete" | "upsert";

export type SyncDiagnosticFileDirection = "upload" | "download";

export type TransferStage =
  | "download"
  | "decrypt"
  | "verify"
  | "write"
  | "read"
  | "encrypt"
  | "upload"
  | "commit";

export interface SnapshotChange {
  type: "file_snapshot_changed";
  path: string;
  stage: "scan" | "event" | "upload" | "verify" | "attachment";
  check:
    | "listing"
    | "missing"
    | "byte_count"
    | "content"
    | "after_read"
    | "read_limit"
    | "before_read";
  expectedSize?: number;
  actualSize?: number | string;
  bytesRead?: number;
  limitBytes?: number;
  bufferBytes?: number;
  expectedMtime?: number | string;
  actualMtime?: number | string;
  expectedCtime?: number | string;
  actualCtime?: number | string;
}

export type SnapshotTimestampChange =
  | { expectedMtime: number; actualMtime: number }
  | { expectedCtime: number | string; actualCtime: number | string };

export type SyncDiagnosticEvent =
  | SnapshotChange
  | (SnapshotTimestampChange & {
      type: "file_snapshot_reverified";
      path: string;
      stage: SnapshotChange["stage"];
      hashMatched: true;
    })
  | { type: "session_started"; pluginVersion: string }
  | {
      type: "file_transfer_stage";
      direction: SyncDiagnosticFileDirection;
      operationId: number;
      stage: TransferStage;
      status: "started" | "completed" | "failed";
      path?: string;
      sizeBytes?: number | null;
    }
  | {
      type: "sync_started";
      source: SyncDiagnosticSource;
    }
  | {
      type: "sync_reconciled";
      source: SyncDiagnosticSource;
      filesScanned: number;
      filesQueuedForUpsert: number;
      filesQueuedForDelete: number;
    }
  | {
      type: "sync_completed";
      source: SyncDiagnosticSource;
    }
  | {
      type: "connection_state_changed";
      state: SyncDiagnosticConnectionState;
    }
  | {
      type: "work_scheduled";
      mode: "immediate" | "deferred";
    }
  | {
      type: "retry_scheduled";
      attempt: number;
      delayMs: number;
    }
  | {
      type: "remote_vault_unavailable";
      reason: "not_found" | "access_denied" | "unknown";
    }
  | {
      type: "storage_quota_exceeded";
    }
  | {
      type: "installation_deferred";
      reason: "unsupported_write" | "disk_full" | "buffer_unavailable";
    }
  | {
      type: "rollback_rejected";
      localRevision: number;
      remoteRevision: number;
    }
  | {
      type: "local_file_queued";
      source?: "scan" | "event";
      operation: SyncDiagnosticFileOperation;
      path: string;
      oldPath?: string;
    }
  | {
      type: "file_sync_started";
      direction: SyncDiagnosticFileDirection;
      operation: "upsert" | "delete";
      path: string;
    }
  | {
      type: "file_sync_completed";
      direction: SyncDiagnosticFileDirection;
      operation: "upsert" | "delete";
      path: string;
      revision?: number;
    }
  | {
      type: "file_sync_failed";
      direction: SyncDiagnosticFileDirection | "local";
      operation: SyncDiagnosticFileOperation;
      path: string;
      oldPath?: string;
      reason: string;
    };

export interface SyncDiagnosticError {
  phase: SyncFailurePhase;
  classification?: SyncDiagnosticErrorClassification;
  error: unknown;
}

export interface SyncDiagnosticsSnapshot {
  count: number;
  text: string;
  records: readonly SyncDiagnosticRecord[];
}

export interface SyncDiagnostics {
  record(event: SyncDiagnosticEvent): void;
  /** Opt in to Rust-formatted events. The sink adds its own timestamp. */
  recordFormatted?(record: Omit<SyncDiagnosticRecord, "timestamp">): void;
  recordError(input: SyncDiagnosticError): void;
  flush?(): Promise<void>;
  clear(): void | Promise<void>;
  getSnapshot(): SyncDiagnosticsSnapshot;
  subscribe(listener: () => void): () => void;
}

export type SyncDiagnosticLevel = "info" | "warn" | "error";

export interface SyncDiagnosticRecord {
  timestamp: string;
  level: SyncDiagnosticLevel;
  event: string;
  details: Record<string, boolean | number | string>;
}

/** Work discovered and completed during a single push or pull invocation. */
export interface SyncOperationProgress extends SyncProgressCounts {
  direction: "push" | "pull";
  totalKnown: boolean;
}
