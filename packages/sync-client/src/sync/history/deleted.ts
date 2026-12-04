import { decryptSyncMetadata } from "../crypto/crypto";
import type { DeletedEntryPageCursor, PurgeDeletedEntryPayload } from "../remote/realtime/protocol";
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
    const purged = await session.purgeDeletedEntries(entries);
    return {
      purged: purged.results.filter((result) => result.status === "accepted").length,
      failures: purged.results.flatMap((result) =>
        result.status === "rejected"
          ? [
              {
                entryId: result.entryId,
                message: result.message,
              },
            ]
          : [],
      ),
    };
  });
}
