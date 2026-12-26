import { t } from "../../i18n";
import type { SynchEntryVersion } from "../contracts";
import { formatBytes } from "../settings/format";

export function formatHistoryTimestamp(value: number): string {
  return new Date(value).toLocaleString();
}

export function formatVersionMeta(
  reason: SynchEntryVersion["reason"] | null,
  encryptedSizeBytes?: number,
  capturedAt?: number | null,
): string {
  const parts: string[] = [];
  if (capturedAt != null) parts.push(formatHistoryTimestamp(capturedAt));
  if (reason) parts.push(formatReason(reason));
  if (encryptedSizeBytes !== undefined) {
    parts.push(t("version.encryptedSize", { size: formatBytes(encryptedSizeBytes) }));
  }
  return parts.join(" · ");
}

function formatReason(reason: SynchEntryVersion["reason"]): string {
  if (reason === "before_delete") {
    return t("version.beforeDelete");
  }
  if (reason === "before_restore") {
    return t("version.beforeRestore");
  }
  if (reason === "manual") {
    return t("version.manual");
  }
  return "Auto";
}
