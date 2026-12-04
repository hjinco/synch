import type { RemoteSyncEntryRow } from "../store/records";

const AUTO_MERGE_TEXT_EXTENSIONS = new Set([".md"]);

export function isAutoMergeTextPath(path: string): boolean {
  return AUTO_MERGE_TEXT_EXTENSIONS.has(extensionOf(path));
}

function extensionOf(path: string): string {
  const fileName = path.split("/").pop() ?? "";
  const dotIndex = fileName.lastIndexOf(".");
  if (dotIndex <= 0) {
    return "";
  }
  return fileName.slice(dotIndex).toLowerCase();
}

export function shouldRequireBaseBlob(
  path: string,
  remote: RemoteSyncEntryRow | null,
): boolean {
  return !!remote && !remote.deleted && !!remote.blobId && isAutoMergeTextPath(path);
}
