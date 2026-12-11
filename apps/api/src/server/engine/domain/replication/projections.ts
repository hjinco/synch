import type { DeletedEntries, EntryStates, EntryVersions } from "./types";

export type EntryVersionSummary = EntryVersions["versions"][number];
export type RestoreSource = Pick<EntryVersionSummary, "sourceRevision" | "op" | "blobId"> & { expiresAt: number };
export type EntryState = EntryStates["entries"][number];
export type DeletedEntry = DeletedEntries["entries"][number];
