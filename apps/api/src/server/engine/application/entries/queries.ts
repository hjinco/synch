import { validateCursorRange, pageWindow } from "../../domain/replication/paging";
import { SyncCoordinatorApplicationError } from "../errors";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type {
  ListStates,
  ListVersions,
  ListDeleted,
  EntryStates,
  EntryVersions,
  DeletedEntries,
} from "../../domain/replication/types";

const MAX_HISTORY_BATCH = 100;
const MAX_DELETED_ENTRIES_BATCH = 100;
const STANDARD_PAGE = 500;
const LARGE_PAGES = new Set([1_000, 2_000]);

// Large continuations are opt-in. Keep the old page boundary for bulky
// envelopes. A UTF-16 code unit can occupy six bytes after JSON escaping.
function pageLimit(entries: EntryStates["entries"], requested: number) {
  if (requested <= STANDARD_PAGE || entries.length <= STANDARD_PAGE) return requested;
  let remaining = 1024 * 1024;
  for (const entry of entries) {
    remaining -= entry.encryptedMetadata.length;
    if (remaining < 0) return STANDARD_PAGE;
  }
  return requested;
}

export function createQueries(
  readTime: () => number,
  stores: Pick<CoordinatorStores, "entries" | "versions" | "state">,
) {
  function listEntryStates(input: ListStates): EntryStates {
    const large = LARGE_PAGES.has(input.limit) && input.after !== null && !input.entryIds;
    const effectiveLimit = large ? input.limit : Math.min(input.limit, STANDARD_PAGE);
    const currentCursor = stores.state.currentCursor();
    const targetCursor = input.targetCursor === null ? currentCursor : input.targetCursor;
    validateCursorRange(input, targetCursor, currentCursor);
    const entries = stores.entries.listEntryStates(
      input.sinceCursor,
      targetCursor,
      input.after,
      effectiveLimit + 1,
      input.entryIds,
    );
    const { page, hasMore, continuation } = pageWindow(entries, pageLimit(entries, effectiveLimit));

    return {
      targetCursor,
      hasMore,
      nextAfter: continuation
        ? {
            updatedSeq: continuation.updatedSeq,
            entryId: continuation.entryId,
          }
        : null,
      entries: page,
    };
  }

  function listDeletedEntries(input: ListDeleted): DeletedEntries {
    const now = readTime();
    const effectiveLimit = Math.min(input.limit, MAX_DELETED_ENTRIES_BATCH);
    const entries = stores.entries.listDeletedEntries(input.before, now, effectiveLimit + 1);
    const { page, hasMore, continuation } = pageWindow(entries, effectiveLimit);

    return {
      entries: page,
      hasMore,
      nextBefore: continuation
        ? {
            deletedAt: continuation.deletedAt,
            entryId: continuation.entryId,
          }
        : null,
    };
  }

  function listEntryVersions(input: ListVersions): EntryVersions {
    const now = readTime();
    const effectiveLimit = Math.min(input.limit, MAX_HISTORY_BATCH);
    const versions = stores.versions.listEntryVersions(
      input.entryId,
      input.before,
      now,
      effectiveLimit + 1,
    );
    const { page, hasMore, continuation } = pageWindow(versions, effectiveLimit);
    if (page.length === 0 && !stores.entries.readEntry(input.entryId)) {
      throw new SyncCoordinatorApplicationError("not_found", {
        message: "entry history not found",
      });
    }

    return {
      entryId: input.entryId,
      versions: page,
      hasMore,
      nextBefore: continuation
        ? {
            capturedAt: continuation.capturedAt,
            versionId: continuation.versionId,
          }
        : null,
    };
  }

  return {
    listStates: listEntryStates,
    listDeleted: listDeletedEntries,
    listVersions: listEntryVersions,
  };
}
