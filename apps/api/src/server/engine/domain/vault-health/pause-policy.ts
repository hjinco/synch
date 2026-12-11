import { isStaleStagedBlobReason } from "../blobs/model";
import type { SyncPauseState } from "./state";

// These prefixes are the identifiers already persisted in vault databases.
const manualPrefix = "manual: ";

export function pauseKind(reason: string) {
	if (reason.startsWith(manualPrefix)) return "manual";
	if (isStaleStagedBlobReason(reason)) return "stale_blob";
	return "unknown";
}

export function decideManualPause(current: SyncPauseState | null, reason: string | null) {
	if (current && pauseKind(current.reason) !== "manual") return { kind: "repair_required" } as const;
	if (reason === null) return { kind: "resume" } as const;
	return { kind: "pause", reason: manualPrefix + reason } as const;
}
