import type { MutationOp, SyncedEntryMetadata } from "../entries";
import type { SyncConflictPolicy } from "../rules/types";

export type TextMergeResult = { status: "clean"; text: string } | { status: "conflict" };

export type ConflictInput =
  | {
      kind: "incoming";
      pending: SyncedEntryMetadata & { entryId: string; op: MutationOp };
      incoming: SyncedEntryMetadata & { entryId: string; deleted: boolean; finalPath: string | null };
    }
  | { kind: "unmerged"; op: MutationOp; policy: SyncConflictPolicy };

export type ConflictAction = "accept" | "verify-file" | "merge" | "copy" | "discard";
