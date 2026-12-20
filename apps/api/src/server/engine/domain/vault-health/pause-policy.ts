import { isStaleStagedBlobReason } from "../blobs/model";
import type { SyncPauseState } from "./state";

// These prefixes are the identifiers already persisted in vault databases.
const manualPrefix = "manual: ";

function isIncident(reason: string) {
  return /^incident\s*:/i.test(reason.trimStart());
}

export function pauseKind(reason: string) {
  if (reason.startsWith(manualPrefix))
    return isIncident(reason.slice(manualPrefix.length)) ? "incident" : "manual";
  if (isStaleStagedBlobReason(reason)) return "stale_blob";
  return "unknown";
}

export function decideManualPause(
  current: SyncPauseState | null,
  reason: string | null,
  source: "operator" | "client" = "operator",
) {
  const kind = current && pauseKind(current.reason);
  if (kind && kind !== "manual" && kind !== "incident") return { kind: "repair_required" } as const;
  if (kind === "incident" && source === "client") return { kind: "operator_required" } as const;
  if (reason === null) return { kind: "resume" } as const;
  // An operator can escalate an existing pause without briefly resuming the vault.
  const escalate = kind === "manual" && isIncident(reason);
  return { kind: "pause", reason: manualPrefix + reason, escalate } as const;
}
