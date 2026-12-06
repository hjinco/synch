import { decryptSyncMetadata } from "../crypto/crypto";
import type {
  DeletedEntryPageCursor,
  PurgeDeletedEntryPayload,
} from "../remote/realtime/protocol";
import type {
  SyncDeletedEntriesPage,
  SyncDeletedEntriesPurgeResult,
  SyncDeletedEntry,
  SyncVersionHistoryServiceDeps,
} from "./contracts";

export async function listDeletedEntries(
  deps: Pick<SyncVersionHistoryServiceDeps, "withRealtimeSession" | "getRemoteVaultKey">,
  before: DeletedEntryPageCursor | null,
  limit: number,
): Promise<SyncDeletedEntriesPage> {
  return await deps.withRealtimeSession(async (session) => {
    const page = await session.listDeletedEntries({ before, limit });
    const entries: SyncDeletedEntry[] = [];
    for (const entry of page.entries) {
      const metadata = await decryptSyncMetadata(
        deps.getRemoteVaultKey(),
        entry.encryptedMetadata,
        {
          entryId: entry.entryId,
          revision: entry.revision,
          op: "delete",
          blobId: null,
        },
      );
      entries.push({
        entryId: entry.entryId,
        path: metadata.path,
        revision: entry.revision,
        deletedAt: entry.deletedAt,
      });
    }
    return {
      entries,
      hasMore: page.hasMore,
      nextBefore: page.nextBefore,
    };
  });
}

export async function purgeDeletedEntries(
  deps: Pick<SyncVersionHistoryServiceDeps, "withRealtimeSession">,
  entries: PurgeDeletedEntryPayload[],
): Promise<SyncDeletedEntriesPurgeResult> {
  return await deps.withRealtimeSession(async (session) => {
    const { results } = await session.purgeDeletedEntries(entries);
    const mismatch = "Purge results do not match the submitted entries.";
    if (results.length !== entries.length) throw new Error(mismatch);
    const failures: SyncDeletedEntriesPurgeResult["failures"] = [];
    for (const [index, result] of results.entries()) {
      if (result.entryId !== entries[index].entryId) throw new Error(mismatch);
      if (result.status === "accepted") continue;
      if (result.status !== "rejected" || typeof result.message !== "string") throw new Error(mismatch);
      failures.push({ entryId: result.entryId, message: result.message });
    }
    return { purged: results.length - failures.length, failures };
  });
}
