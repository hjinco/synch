import { encryptSyncMetadata } from "../crypto/crypto";
import type {
  EntryVersion,
  EntryVersionRestoredResponse,
  RestoreEntryVersionBatchResult,
  RestoreEntryVersionPayload,
  SyncRealtimeSession,
} from "../remote/realtime/protocol";
import type {
  RestorableEntry,
  SyncDeletedEntriesRestoreResult,
  SyncDeletedEntryRestoreFailure,
  SyncVersionHistoryServiceDeps,
} from "./contracts";
import { decryptVersionMetadata, findLatestRestorableEntryVersion } from "./versions";

type RestoreDeps = Pick<
  SyncVersionHistoryServiceDeps,
  "getStore" | "runLocalMutationWork" | "getRemoteVaultKey" | "withRealtimeSession" | "pullOnce" | "recoverUnconfirmedRestore"
>;

interface PreparedRestore {
  payload: RestoreEntryVersionPayload;
  sourceRevision: number;
}

function verifyRestore({ payload, sourceRevision }: PreparedRestore, result: EntryVersionRestoredResponse) {
  if (
    result.entryId !== payload.entryId ||
    result.restoredFromVersionId !== payload.versionId ||
    result.restoredFromRevision !== sourceRevision ||
    result.revision !== payload.baseRevision + 1
  ) {
    throw new Error("Restore confirmation does not match the requested version.");
  }
}

function countConfirmedRestores(
  prepared: readonly PreparedRestore[],
  results: readonly RestoreEntryVersionBatchResult[],
  failures: SyncDeletedEntryRestoreFailure[],
): number {
  // The server returns one result per submitted version in request order.
  const mismatch = "Restore results do not match the submitted entries.";
  if (results.length !== prepared.length) throw new Error(mismatch);
  let restored = 0;
  for (const [index, result] of results.entries()) {
    const request = prepared[index];
    if (result.status === "accepted") {
      verifyRestore(request, result);
      restored++;
    } else if (
      result.status === "rejected" &&
      result.entryId === request.payload.entryId &&
      result.versionId === request.payload.versionId &&
      typeof result.message === "string"
    ) {
      failures.push({ entryId: result.entryId, message: result.message });
    } else {
      throw new Error(mismatch);
    }
  }
  return restored;
}

async function finishRestore(
  deps: RestoreDeps,
  session: SyncRealtimeSession,
  countConfirmed: () => number,
): Promise<number> {
  let restored: number;
  try {
    restored = countConfirmed();
  } catch (error) {
    // The server skips the requesting socket when broadcasting a committed restore.
    // Read from the saved cursor even if the reply cannot confirm what changed.
    try {
      await deps.recoverUnconfirmedRestore(session);
    } catch (pullError) {
      const message = error instanceof Error ? error.message : String(error);
      throw Object.assign(new Error(`${message} Could not fetch the latest vault changes.`), {
        cause: error, pullError,
      });
    }
    throw error;
  }
  if (restored > 0) await deps.pullOnce(session);
  return restored;
}

async function prepareRestore(
  deps: Pick<SyncVersionHistoryServiceDeps, "getRemoteVaultKey">,
  entry: RestorableEntry,
  version: EntryVersion,
): Promise<PreparedRestore> {
  if (!Number.isSafeInteger(entry.revision + 1)) {
    throw new Error("The restored revision exceeds the supported range.");
  }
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
    sourceRevision: version.sourceRevision,
    payload: {
      entryId: entry.entryId,
      versionId: version.versionId,
      baseRevision: entry.revision,
      op: version.op,
      blobId: version.blobId,
      encryptedMetadata,
    },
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

    const prepared = await prepareRestore(deps, entry, version);
    await deps.withRealtimeSession(async (session) => {
      const result = await session.restoreEntryVersion(prepared.payload);
      await finishRestore(deps, session, () => {
        verifyRestore(prepared, result);
        return 1;
      });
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
    const prepared: PreparedRestore[] = [];

    return await deps.withRealtimeSession(async (session) => {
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
          prepared.push(await prepareRestore(deps, entry, version));
        } catch (error) {
          failures.push({
            entryId: entry.entryId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      if (prepared.length === 0) return { restored: 0, failures };

      const { results } = await session.restoreEntryVersions(prepared.map(item => item.payload));
      const restored = await finishRestore(deps, session, () => countConfirmedRestores(prepared, results, failures));
      return { restored, failures };
    });
  });
}
