import { Platform } from "obsidian";
import type { SyncLogRow } from "../contracts";

// Build the index only for rows actually searched. Evicted rows can be collected.
const searchable = new WeakMap<SyncLogRow, string>();

export function searchLogs(records: readonly SyncLogRow[], query: string) {
  const term = query.trim().toLowerCase();
  if (!term) return records;
  // An alias such as F1 must not match F10 or a hex session ID.
  if (/^[fpes][0-9]+$/.test(term)) {
    const alias = term.toUpperCase();
    return records.filter(row => row.context?.split(" ").includes(alias));
  }
  return records.filter(row => {
    let text = searchable.get(row);
    if (!text) {
      text = [row.position, row.event, row.context, JSON.stringify(row.details)].join(" ").toLowerCase();
      searchable.set(row, text);
    }
    return text.includes(term);
  });
}

export async function downloadTrace(bytes: Uint8Array, doc: Document): Promise<boolean> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filename = "synch-" + stamp + ".synctrace";
  const parts = [bytes.buffer instanceof ArrayBuffer && !bytes.byteOffset && bytes.byteLength === bytes.buffer.byteLength
    ? bytes.buffer : new Uint8Array(bytes).buffer];
  const type = "application/octet-stream";
  if (Platform.isMobile && typeof navigator.share === "function" && typeof File !== "undefined") {
    const files = [new File(parts, filename, { type })];
    if (navigator.canShare?.({ files })) {
      await navigator.share({ files });
      return true;
    }
  }
  if (
    !doc?.body
    || typeof Blob === "undefined"
    || typeof URL === "undefined"
    || typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }

  const blob = new Blob(parts, { type });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = doc.body.createEl("a");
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
