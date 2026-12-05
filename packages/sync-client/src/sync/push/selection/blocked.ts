import { isCurrentMutation } from "../../store/mutation-version";
import { withSyncState } from "../../state/concurrency/coordinator";
import type { PendingMutationRow } from "../../store/records";
import type { SyncStore } from "../../store/ports";

export async function unblockFileSizeBlockedMutations(
  store: Pick<SyncStore, "listBlockedDirtyEntriesByReason" | "getDirtyEntryMutation" | "updateDirtyEntry" | "getEntryById" | "getEntryByPath">,
  maxFileSizeBytes: number,
): Promise<number> {
  const blocked = await store.listBlockedDirtyEntriesByReason("file_too_large");
  let unblocked = 0;
  for (const mutation of blocked) {
    if (!shouldUnblockFileSizeMutation(mutation, maxFileSizeBytes)) {
      continue;
    }

    await withSyncState(store, { entryIds: [mutation.entryId] }, async () => {
      const current = await store.getDirtyEntryMutation(mutation.entryId);
      if (!isCurrentMutation(current, mutation)) return;
      await store.updateDirtyEntry({
        ...mutation,
        status: "pending",
        blockedReason: null,
        blockedEncryptedSizeBytes: null,
        blockedMaxFileSizeBytes: null,
      });
      unblocked += 1;
    });
  }

  return unblocked;
}

function shouldUnblockFileSizeMutation(
  mutation: PendingMutationRow,
  maxFileSizeBytes: number,
): boolean {
  if (maxFileSizeBytes === 0) {
    return true;
  }

  const encryptedSizeBytes = mutation.blockedEncryptedSizeBytes;
  return (
    typeof encryptedSizeBytes === "number" &&
    encryptedSizeBytes <= maxFileSizeBytes
  );
}
