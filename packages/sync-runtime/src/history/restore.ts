import { encryptSyncMetadata } from "../crypto/crypto";
import type {
  EntryVersion,
  RestoreEntryVersionPayload,
} from "../remote/realtime/protocol";
import type {
  RestorableEntry,
  SyncDeletedEntriesRestoreResult,
  SyncDeletedEntryRestoreFailure,
  SyncVersionHistoryServiceDeps,
} from "./contracts";
import { summarizeBatch } from "./deleted";
import { decryptVersionMetadata, findLatestRestorableEntryVersion } from "./versions";

type RestoreDeps = Pick<
  SyncVersionHistoryServiceDeps,
  "getStore" | "runLocalMutationWork" | "getRemoteVaultKey" | "withRealtimeSession" | "pullOnce"
>;

async function createRestoreEntryVersionPayload(
  deps: Pick<SyncVersionHistoryServiceDeps, "getRemoteVaultKey">,
  entry: RestorableEntry,
  version: EntryVersion,
): Promise<RestoreEntryVersionPayload> {
  const metadata = await decryptVersionMetadata(deps, entry.entryId, version);
  const encryptedMetadata = await encryptSyncMetadata(
    deps.getRemoteVaultKey(),
    metadata,
    {
      entryId: entry.entryId,
      revision: entry.revision + 1,
      op: version.op,
      blobId: version.blobId,
    },
  );
  return {
    entryId: entry.entryId,
    versionId: version.versionId,
    baseRevision: entry.revision,
    op: version.op,
    blobId: version.blobId,
    encryptedMetadata,
  };
}

export async function restoreEntryVersionForPath(
  deps: RestoreDeps,
  path: string,
  version: EntryVersion,
): Promise<void> {
  await deps.runLocalMutationWork(async () => {
    const store = deps.getStore();
    const entry = await store.getEntryByPath(path);
    if (!entry || entry.deleted) {
      throw new Error("The active file is not synced.");
    }
    const dirty = await store.getDirtyEntryMutation(entry.entryId);
    if (dirty) {
      throw new Error("Sync local changes before restoring version history.");
    }

    const payload = await createRestoreEntryVersionPayload(deps, entry, version);
    await deps.withRealtimeSession(async (session) => {
      await session.restoreEntryVersion(payload);
      await deps.pullOnce(session);
    });
  });
}

export async function restoreDeletedEntries(
  deps: RestoreDeps,
  entries: RestorableEntry[],
): Promise<SyncDeletedEntriesRestoreResult> {
  return await deps.runLocalMutationWork(async () => {
    const store = deps.getStore();
    const failures: SyncDeletedEntryRestoreFailure[] = [];
    const payloads: RestoreEntryVersionPayload[] = [];

    await deps.withRealtimeSession(async (session) => {
      for (const entry of entries) {
        const dirty = await store.getDirtyEntryMutation(entry.entryId);
        if (dirty) {
          failures.push({
            entryId: entry.entryId,
            message: "Sync local changes before restoring this deleted file.",
          });
          continue;
        }

        const version = await findLatestRestorableEntryVersion(
          session,
          entry.entryId,
        );
        if (!version) {
          failures.push({
            entryId: entry.entryId,
            message: "No restorable version exists for this deleted file.",
          });
          continue;
        }

        try {
          payloads.push(await createRestoreEntryVersionPayload(deps, entry, version));
        } catch (error) {
          failures.push({
            entryId: entry.entryId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (payloads.length === 0) {
        return;
      }

      const restored = await session.restoreEntryVersions(payloads);
      const batch = summarizeBatch(restored.results);
      for (const failure of batch.failures) failures.push(failure);
      if (batch.accepted > 0) {
        await deps.pullOnce(session);
      }
    });

    return {
      restored: entries.length - failures.length,
      failures,
    };
  });
}
