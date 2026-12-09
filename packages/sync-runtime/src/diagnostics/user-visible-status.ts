import { wasmRuntime } from "../wasm";
import type { SyncOperationProgress } from "./types";
export type UserVisibleSyncState =
  | "not_ready"
  | "paused"
  | "pending"
  | "reconciling"
  | "syncing"
  | "offline"
  | "reconnecting"
  | "up_to_date"
  | "attention_needed";

interface SyncProgressCounts {
  completedEntries: number;
  totalEntries: number;
}

/** Whole-vault status, independent of any active sync operation. */
export interface VaultSyncProgress extends SyncProgressCounts {
  direction?: never;
  totalKnown?: never;
}

export type { SyncOperationProgress } from "./types";

export type UserVisibleSyncProgress = VaultSyncProgress | SyncOperationProgress;

export function getUserVisibleSyncPercent(
  progress: UserVisibleSyncProgress | null,
): number | null {
  if (!progress) return null;
  return wasmRuntime().syncPercent(progress.completedEntries, progress.totalEntries, progress.totalKnown !== false) ?? null;
}

export function getUserVisibleSyncDisplayPercent(
  state: UserVisibleSyncState,
  progress: UserVisibleSyncProgress | null = null,
): number {
  return getUserVisibleSyncPercent(progress) ?? (state === "up_to_date" ? 100 : 0);
}
