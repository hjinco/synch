import type { SyncDiagnosticRecord } from "@synch/sync-runtime/diagnostics";

import type { SynchSyncLogs } from "../contracts";

export type SyncLogFilter = "all" | "errors" | "warnings" | "files";

const FILE_EVENT_TYPES = new Set([
  "local_file_queued",
  "file_sync_started",
  "file_sync_completed",
  "file_sync_failed",
  "file_transfer_stage",
]);

export function isFileDiagnosticRecord(record: SyncDiagnosticRecord): boolean {
  if (FILE_EVENT_TYPES.has(record.event)) {
    return true;
  }
  const path = record.details.path;
  if (typeof path === "string" && path.length > 0) {
    return true;
  }
  const oldPath = record.details.oldPath;
  return typeof oldPath === "string" && oldPath.length > 0;
}

export function matchesSyncLogFilter(
  record: SyncDiagnosticRecord,
  filter: SyncLogFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "errors":
      return record.level === "error";
    case "warnings":
      return record.level === "warn";
    case "files":
      return isFileDiagnosticRecord(record);
  }
}

export function matchesSyncLogQuery(
  record: SyncDiagnosticRecord,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) {
    return true;
  }
  if (
    record.event.toLowerCase().includes(normalizedQuery)
    || record.level.toLowerCase().includes(normalizedQuery)
    || record.timestamp.toLowerCase().includes(normalizedQuery)
  ) {
    return true;
  }
  for (const [key, value] of Object.entries(record.details)) {
    if (
      key.toLowerCase().includes(normalizedQuery)
      || String(value).toLowerCase().includes(normalizedQuery)
    ) {
      return true;
    }
  }
  return false;
}

export function filterSyncLogRecords(
  records: readonly SyncDiagnosticRecord[],
  filter: SyncLogFilter,
  query: string,
): SyncDiagnosticRecord[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (filter === "all" && !normalizedQuery) {
    return records.slice();
  }
  const matched: SyncDiagnosticRecord[] = [];
  for (const record of records) {
    if (
      matchesSyncLogFilter(record, filter)
      && matchesSyncLogQuery(record, normalizedQuery)
    ) {
      matched.push(record);
    }
  }
  return matched;
}

export function formatLogTimestamp(timestamp: string): string {
  const match = timestamp.match(/T(\d{2}:\d{2}:\d{2})/);
  return match?.[1] ?? timestamp;
}

export interface FormattedRecordSummary {
  path: string | null;
  detailsText: string;
}

export function formatRecordDetailsSummary(
  record: SyncDiagnosticRecord,
): FormattedRecordSummary {
  let path: string | null = null;
  const parts: string[] = [];

  for (const [key, value] of Object.entries(record.details)) {
    if (key === "path" && typeof value === "string" && value.length > 0) {
      path = value;
      continue;
    }
    parts.push(`${key}=${String(value)}`);
  }

  return {
    path,
    detailsText: parts.join(" · "),
  };
}

export function countBufferedRecords(
  displayed: readonly SyncDiagnosticRecord[],
  latest: readonly SyncDiagnosticRecord[],
): number {
  if (latest.length === 0) {
    return 0;
  }
  if (displayed.length === 0) {
    return latest.length;
  }

  const lastDisplayed = displayed[displayed.length - 1];
  if (!lastDisplayed) {
    return latest.length;
  }

  for (let i = latest.length - 1; i >= 0; i -= 1) {
    if (latest[i] === lastDisplayed) {
      return latest.length - 1 - i;
    }
  }

  // Fallback when snapshots recreate record objects (e.g. restored or mocked).
  for (let i = latest.length - 1; i >= 0; i -= 1) {
    const candidate = latest[i];
    if (
      candidate
      && candidate.timestamp === lastDisplayed.timestamp
      && candidate.event === lastDisplayed.event
      && candidate.level === lastDisplayed.level
    ) {
      return latest.length - 1 - i;
    }
  }

  return Math.max(0, latest.length - displayed.length) || latest.length;
}

function formatDetailValueForExport(value: boolean | number | string): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function formatRecordLineForExport(record: SyncDiagnosticRecord): string {
  const detailParts = Object.entries(record.details).map(
    ([key, value]) => `${key}=${formatDetailValueForExport(value)}`,
  );
  const prefix = `${record.timestamp} [${record.level.toUpperCase()}] ${record.event}`;
  return detailParts.length > 0 ? `${prefix} ${detailParts.join(" ")}` : prefix;
}

export function buildExportText(
  snapshot: SynchSyncLogs,
  filteredRecords: readonly SyncDiagnosticRecord[],
  isFiltered: boolean,
): string {
  if (!isFiltered) {
    return snapshot.text;
  }
  const headerLine = snapshot.text.split("\n")[0] || "Synch sync diagnostics";
  const lines = [
    headerLine,
    `Filtered: ${filteredRecords.length} of ${snapshot.count}`,
    ...filteredRecords.map(formatRecordLineForExport),
  ];
  return lines.join("\n");
}

export function buildExportFilename(now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `synch-diagnostics-${stamp}.txt`;
}

export function downloadTextFile(
  filename: string,
  text: string,
  doc?: Document | null,
): boolean {
  const targetDoc = doc ?? (typeof activeDocument !== "undefined" ? activeDocument : null);
  if (
    !targetDoc?.body
    || typeof Blob === "undefined"
    || typeof URL === "undefined"
    || typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = targetDoc.body.createEl("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    anchor.hidden = true;
    try {
      anchor.click();
    } finally {
      anchor.remove();
    }
    return true;
  } finally {
    if (typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(objectUrl);
    }
  }
}
