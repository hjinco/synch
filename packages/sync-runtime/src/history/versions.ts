import { decryptSyncMetadata } from "../crypto/crypto";
import type { EntryVersion, EntryVersionPageCursor, SyncRealtimeSession } from "../remote/realtime/protocol";
import type { SyncVersionHistoryServiceDeps } from "./contracts";

const VERSION_RESTORE_PAGE_SIZE = 25;

export async function listVersionPage(
  session: Pick<SyncRealtimeSession, "listEntryVersions">,
  entryId: string,
  before: EntryVersionPageCursor | null,
  limit: number,
) {
  const page = await session.listEntryVersions({ entryId, before, limit });
  if (page.entryId !== entryId) throw new Error("Version history returned a different entry.");
  // The server sorts by descending capture time and then descending version UUID.
  const next = page.nextBefore;
  if (before && next) {
    const earlier = next.capturedAt === before.capturedAt
      ? next.versionId < before.versionId
      : next.capturedAt < before.capturedAt;
    if (!earlier) throw new Error("Version history returned a cursor that did not advance.");
  }
  return page;
}

export async function findLatestRestorableEntryVersion(
  session: Pick<SyncRealtimeSession, "listEntryVersions">,
  entryId: string,
): Promise<EntryVersion | null> {
  let before: EntryVersionPageCursor | null = null;

  do {
    const page = await listVersionPage(session, entryId, before, VERSION_RESTORE_PAGE_SIZE);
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
