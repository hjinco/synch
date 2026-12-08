import { wasmRuntime } from "../wasm/runtime";
import type { SyncDiagnosticError, SyncDiagnosticEvent, SyncDiagnosticRecord } from "./types";

export type { SyncDiagnosticLevel, SyncDiagnosticRecord } from "./types";

/** Rust decides each event's level and details. */
export function formatDiagnosticEvent(event: SyncDiagnosticEvent, timestamp: string): SyncDiagnosticRecord {
  return wasmRuntime().formatDiagnosticEvent(event, timestamp);
}

/** Only the error's name, code, status and message cross into Rust, which redacts and bounds them. */
export function formatDiagnosticError(input: SyncDiagnosticError, timestamp: string): SyncDiagnosticRecord {
  const { error } = input;
  const record = typeof error === "object" && error !== null ? error as Record<string, unknown> : null;
  const name = error instanceof Error ? error.name : typeof record?.name === "string" ? record.name : "Error";
  const code = typeof record?.code === "string" ? record.code : "";
  const status = typeof record?.status === "number" ? record.status : undefined;
  const message = error instanceof Error
    ? error.message
    : typeof record?.message === "string" ? record.message : typeof error === "string" ? error : "";
  return wasmRuntime().formatDiagnosticError(
    input.phase, input.classification, name, code, status, message, timestamp,
  );
}

export function formatDiagnosticText(pluginVersion: string, records: readonly SyncDiagnosticRecord[]): string {
  // Hosts without a manifest version still produce a readable header.
  return wasmRuntime().formatDiagnosticText(String(pluginVersion), records);
}
