import { check } from "../errors";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { Commit } from "./commit";
import {
  decideRestore,
  rejectedRestore,
  type PreparedRestore,
} from "../../domain/replication/restore-policy";
import type {
  Mutation,
  RestoreInput,
  RestoreResult,
  RestoreEntryVersionBatchResult,
} from "../../domain/replication/types";
import type { EntrySession } from "../ports/session";

type Stores = Pick<CoordinatorStores, "entries" | "versions" | "state">;

function prepareRestores(
  stores: Stores,
  restores: readonly RestoreInput[],
  now: number,
): PreparedRestore[] {
  return restores.map((restore) => {
    check(
      restore &&
        typeof restore === "object" &&
        "blobId" in restore &&
        !("contentRef" in restore) &&
        !("transferId" in restore),
      "invalid_mutations",
    );
    const current = stores.entries.readEntry(restore.entryId);
    const target = current
      ? stores.versions.readRestoreSource(restore.entryId, restore.versionId)
      : null;
    return decideRestore(restore, current, target, now);
  });
}

// V2 has no client mutation ID for restores. Only submitted items get an
// ID and a position in the commit response, even for repeated version IDs.
function prepareV2RestoreBatch(prepared: readonly PreparedRestore[], newId: () => string) {
  const mutations: Mutation[] = [];
  const items = prepared.map((restore) => {
    if (restore.status === "rejected") return restore;
    const { mutation, ...source } = restore;
    const commitIndex = mutations.length;
    mutations.push({ ...mutation, mutationId: newId() });
    return { ...source, commitIndex };
  });
  return { mutations, items };
}

export async function restoreEntries(
  stores: Stores,
  commitBatch: Commit,
  author: EntrySession,
  input: { restores: RestoreInput[] },
  now: number,
  newId: () => string,
): Promise<RestoreResult> {
  const prepared = prepareRestores(stores, input.restores, now);
  const { mutations, items } = prepareV2RestoreBatch(prepared, newId);
  const batch = mutations.length ? await commitBatch(author, { mutations }, "restore") : null;

  const results = items.map((restore): RestoreEntryVersionBatchResult => {
    if (restore.status === "rejected") return restore;
    const commit = batch?.results[restore.commitIndex];
    if (!commit)
      return rejectedRestore(
        restore,
        "restore_commit_pending",
        "entry version restore has not been committed",
      );
    if (commit.status === "rejected") {
      return {
        ...rejectedRestore(restore, commit.code, commit.message),
        expectedBaseRevision: commit.expectedBaseRevision,
        receivedBaseRevision: commit.receivedBaseRevision,
      };
    }
    return {
      status: "accepted",
      entryId: restore.entryId,
      restoredFromVersionId: restore.versionId,
      restoredFromRevision: restore.sourceRevision,
      cursor: commit.cursor,
      revision: commit.revision,
    };
  });
  return {
    cursor: batch?.cursor ?? stores.state.currentCursor(),
    results,
    broadcastCursor: batch?.broadcastCursor ?? null,
  };
}
