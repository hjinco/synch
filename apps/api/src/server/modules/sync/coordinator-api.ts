import { usesContentRefs } from "./websocket/requests";
import { createSocketFiles } from "./v3/socket-transfer";
import {
  SyncCoordinatorApplicationError,
  type SocketSession,
  type VaultOperations,
} from "../../engine";
import type {
  CommitMutationsMessage,
  ListDeletedEntriesMessage,
  ListEntryStatesMessage,
  ListEntryVersionsMessage,
  PurgeDeletedEntriesMessage,
  RestoreEntryVersionMessage,
  RestoreEntryVersionsMessage,
} from "./websocket/requests";
import type {
  CommitMutationsResult,
  DeletedEntriesListedMessage,
  DeletedEntriesPurgeResult,
  EntryStatesListedMessage,
  EntryVersionsListedMessage,
  RestoreEntryVersionResult,
  RestoreEntryVersionsResult,
} from "./websocket/responses";

export type CoordinatorApi = ReturnType<typeof createCoordinatorApi>;

function commitResponse(
  requestId: string,
  {
    cursor,
    results,
    broadcastCursor,
  }: Awaited<ReturnType<VaultOperations["entries"]["commitV3" | "commit"]>>,
): CommitMutationsResult {
  return {
    message: { type: "commit_mutations_committed", requestId, cursor, results },
    broadcastCursor,
  };
}

/** Preserve the coordinator RPC and WebSocket envelopes at the transport boundary. */
export function createCoordinatorApi({
  entries,
  uploads,
  downloads,
  blobs,
  vault,
  connections,
  maintenance,
}: VaultOperations) {
  return {
    files: createSocketFiles({ entries, uploads, downloads }),
    setSyncPause: vault.setSyncPause,
    readSyncPause: vault.readSyncPause,
    repairSyncState: vault.repair,
    applyVaultPolicy: vault.applyPolicy,
    purgeVault: vault.purge,
    stageBlob: blobs.stage,
    abortStagedBlob: blobs.abort,
    canReadBlob: blobs.canRead,
    deleteBlob: blobs.delete,
    runGc: blobs.runGc,
    requireAccess: connections.requireAccess,
    hello: connections.hello,
    prepareRenewal: connections.prepareRenewal,
    reauthenticateAfterMs: connections.reauthenticateAfterMs,
    storageStatus: vault.storageStatus,
    detachLocalVault: connections.detach,
    prepareSocketSession: connections.prepare,
    completeSocketOpen: connections.opened,
    assertSessionAccess: connections.assertSessionAccess,
    handleSocketClose: connections.closed,
    handleAlarm: maintenance.run,
    async flushHealthSummary(...args: Parameters<typeof maintenance.flushSummary>) {
      await maintenance.flushSummary(...args);
    },

    async listEntryStates(
      session: SocketSession,
      input: ListEntryStatesMessage,
    ): Promise<EntryStatesListedMessage> {
      return {
        type: "entry_states_listed",
        requestId: input.requestId,
        ...(await entries.listStates(session, input)),
      };
    },
    async listEntryVersions(
      session: SocketSession,
      input: ListEntryVersionsMessage,
    ): Promise<EntryVersionsListedMessage> {
      return {
        type: "entry_versions_listed",
        requestId: input.requestId,
        ...(await entries.listVersions(session, input)),
      };
    },
    async listDeletedEntries(
      session: SocketSession,
      input: ListDeletedEntriesMessage,
    ): Promise<DeletedEntriesListedMessage> {
      return {
        type: "deleted_entries_listed",
        requestId: input.requestId,
        ...(await entries.listDeleted(session, input)),
      };
    },
    queueCommit(session: SocketSession, { mutations, requestId }: CommitMutationsMessage) {
      if (!usesContentRefs(mutations) || !mutations.some((m) => m.transferId)) return;
      const queued = entries.queueCommitV3(session, mutations);
      return {
        release: queued.release,
        run: async (current: SocketSession) => commitResponse(requestId, await queued.run(current)),
      };
    },
    async commitMutations(
      session: SocketSession,
      { mutations, requestId }: CommitMutationsMessage,
    ) {
      return commitResponse(
        requestId,
        usesContentRefs(mutations)
          ? await entries.commitV3(session, { mutations })
          : await entries.commit(session, { mutations }),
      );
    },
    async restoreEntryVersions(
      session: SocketSession,
      input: RestoreEntryVersionsMessage,
    ): Promise<RestoreEntryVersionsResult> {
      const { cursor, results, broadcastCursor } = await entries.restore(session, input);
      return {
        message: { type: "entry_versions_restored", requestId: input.requestId, cursor, results },
        broadcastCursor,
      };
    },
    async restoreEntryVersion(
      session: SocketSession,
      input: RestoreEntryVersionMessage,
    ): Promise<RestoreEntryVersionResult> {
      const {
        results: [result],
        broadcastCursor,
      } = await entries.restore(session, { restores: [input] });
      if (!result) throw new Error("restore batch returned no result");
      if (result.status === "rejected") {
        const details =
          result.code === "stale_revision"
            ? {
                expectedBaseRevision: result.expectedBaseRevision,
                receivedBaseRevision: result.receivedBaseRevision,
              }
            : { message: result.message };
        throw new SyncCoordinatorApplicationError(result.code, details);
      }
      const { status: _status, ...restored } = result;
      return {
        message: { type: "entry_version_restored", requestId: input.requestId, ...restored },
        broadcastCursor,
      };
    },
    async purgeDeletedEntries(
      session: SocketSession,
      input: PurgeDeletedEntriesMessage,
    ): Promise<DeletedEntriesPurgeResult> {
      const { results } = await entries.purge(session, input);
      return {
        message: { type: "deleted_entries_purged", requestId: input.requestId, results },
      };
    },
  };
}
