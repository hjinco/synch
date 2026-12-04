import { decryptSyncMetadata } from "../crypto/crypto";
import type { EntryVersion, EntryVersionPageCursor, SyncRealtimeSession } from "../remote/realtime/protocol";
import type { SyncVersionHistoryServiceDeps } from "./contracts";

const VERSION_RESTORE_PAGE_SIZE = 25;

export async function findLatestRestorableEntryVersion(
  session: Pick<SyncRealtimeSession, "listEntryVersions">,
  entryId: string,
): Promise<EntryVersion | null> {
  let before: EntryVersionPageCursor | null = null;

  do {
    const page = await session.listEntryVersions({
      entryId,
      before,
      limit: VERSION_RESTORE_PAGE_SIZE,
    });
    const version = page.versions.find(
      (candidate) => candidate.op === "upsert" && candidate.blobId,
    );
    if (version) {
      return version;
    }
    before = page.nextBefore;
  } while (before);

  return null;
}

export function decryptVersionMetadata(
  deps: Pick<SyncVersionHistoryServiceDeps, "getRemoteVaultKey">,
  entryId: string,
  version: EntryVersion,
) {
  return decryptSyncMetadata(deps.getRemoteVaultKey(), version.encryptedMetadata, {
    entryId,
    revision: version.sourceRevision,
    op: version.op,
    blobId: version.blobId,
  });
}
