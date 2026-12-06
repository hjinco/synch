import type { LocalEntry, LocalFileStat, MutationOp, RemoteEntry } from "../../entries";

export interface ScanFile extends LocalFileStat {
  path: string;
  existing: LocalEntry | null;
  pendingDelete: boolean;
}

export interface MissingFile {
  local: LocalEntry;
  base: RemoteEntry | null;
}

export interface ReconcileInput {
  files: readonly (ScanFile & { hash: string; base: RemoteEntry | null })[];
  missing: readonly MissingFile[];
  now: number;
}

export type ReconcileAction =
  | { kind: "refresh"; local: LocalEntry }
  | { kind: "upsert"; path: string; hash: string; previous: LocalEntry | null; base: RemoteEntry | null; requireBaseBlob: boolean }
  | { kind: "forget"; entryId: string }
  | { kind: "delete"; deletion: LocalDeletion };

export interface ScanEntry {
  entryId: string;
  remote: RemoteEntry | null;
  local: LocalEntry | null;
}

export type BaselineUpdate =
  | { entryId: string; deleteEntry: true }
  | { entryId: string; clearDirty: true; local: LocalEntry };

export interface LocalDeletion {
  local: LocalEntry;
  mutation: { entryId: string; base: RemoteEntry; path: string; hash: null };
}

export type LocalChange =
  | { kind: "delete"; path: string; base: RemoteEntry | null; now: number }
  | {
      kind: "upsert";
      source: "edit" | "pull" | "rename";
      path: string;
      hash: string;
      stat: LocalFileStat | null;
      existing: LocalEntry | null;
      base: RemoteEntry | null;
      pending: { op: MutationOp; hash: string | null } | null;
    };

export type LocalAction =
  | { kind: "ignore" }
  | { kind: "refresh"; local: LocalEntry }
  | { kind: "upsert"; requireBaseBlob: boolean }
  | { kind: "forget" }
  | { kind: "delete"; deletion: LocalDeletion };
