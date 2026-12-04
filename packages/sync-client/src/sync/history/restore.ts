import { encryptSyncMetadata } from "../crypto/crypto";
import type { EntryVersion, RestoreEntryVersionPayload } from "../remote/realtime/protocol";
import type {
  RestorableEntry,
  SyncDeletedEntriesRestoreResult,
  SyncDeletedEntryRestoreFailure,
  SyncVersionHistoryServiceDeps,
} from "./contracts";
import { decryptVersionMetadata, findLatestRestorableEntryVersion } from "./versions";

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
  deps: Pick<SyncVersionHistoryServiceDeps, "getStore" | "runLocalMutationWork" | "getRemoteVaultKey" | "withRealtimeSession" | "pullOnce">,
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
  deps: Pick<SyncVersionHistoryServiceDeps, "getStore" | "runLocalMutationWork" | "getRemoteVaultKey" | "withRealtimeSession" | "pullOnce">,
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
            message: toRestoreFailureMessage(error),
          });
        }
      }

      if (payloads.length === 0) {
        return;
      }

      const restored = await session.restoreEntryVersions(payloads);
      const accepted = restored.results.filter(
        (result) => result.status === "accepted",
      );
      for (const rejected of restored.results) {
        if (rejected.status === "rejected") {
          failures.push({
            entryId: rejected.entryId,
            message: rejected.message,
          });
        }
      }

      if (accepted.length > 0) {
        await deps.pullOnce(session);
      }
    });

    return {
      restored: entries.length - failures.length,
      failures,
    };
  });
}

function toRestoreFailureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
