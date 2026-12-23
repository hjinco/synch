import type { DeletedEntries, EntryStates, EntryVersions } from "./types";

export type EntryVersionSummary = EntryVersions["versions"][number];
export type RestoreSource = Pick<EntryVersionSummary, "sourceRevision" | "op" | "blobId"> & {
  expiresAt: number;
};
export type EntryState = EntryStates["entries"][number];
export type DeletedEntry = DeletedEntries["entries"][number];

export function revisionContent(
  blobId: string | null,
  kind: "whole" | "block" | "manifest" | "page" | null,
  sizeBytes: number | null,
) {
  if (!blobId) return { contentRef: null, rootCipherBytes: null };
  if (kind === "page") throw new Error("A page cannot be an entry root");
  // A legacy reference can predate the blob catalog. Its size remains unknown.
  return { contentRef: { rootId: blobId, rootKind: kind ?? "whole" }, rootCipherBytes: sizeBytes };
}
