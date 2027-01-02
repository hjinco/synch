import type { SyncFailurePhase } from "./events";
import type { TraceStream } from "../wasm/bindings.js";

export type TraceFailure =
  | "offline"
  | "remote_vault_unavailable"
  | "storage_quota_exceeded"
  | "rollback_rejected"
  | "unexpected";

export interface SnapshotChange {
  type: "file_snapshot_changed";
  path: string;
  stage: "scan" | "event" | "upload" | "verify" | "attachment";
  check: "listing" | "missing" | "byte_count" | "content" | "after_read" | "read_limit" | "before_read";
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

export type SnapshotEvent =
  | SnapshotChange
  | (SnapshotTimestampChange & {
      type: "file_snapshot_reverified";
      path: string;
      stage: SnapshotChange["stage"];
      hashMatched: true;
    });

export interface TraceSource {
  openTrace(session: Uint8Array, version: Uint32Array, mobile: boolean): TraceStream | undefined;
}

export interface TraceSink {
  snapshot(event: SnapshotEvent): void;
  issue(phase: SyncFailurePhase, reason: TraceFailure): void;
}

/** The captured observer belongs to the opt-in interval and the current store. */
export interface SyncRecording {
  readonly recording: boolean;
  attachTrace(source: TraceSource): () => void;
  onRecordingChange(listener: (active: boolean) => void): () => void;
  capture(): TraceSink | undefined;
}

export interface SnapshotObserver {
  readonly recording: boolean;
  capture(): Pick<TraceSink, "snapshot"> | undefined;
}

export function captureTrace<T>(source?: { readonly recording: boolean; capture(): T | undefined }): T | undefined {
  try { return source?.recording ? source.capture() : undefined; }
  catch { return undefined; }
}
