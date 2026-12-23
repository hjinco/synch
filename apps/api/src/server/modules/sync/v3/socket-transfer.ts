import {
  rejectOversizedMetadata,
  SyncCoordinatorApplicationError,
  type EntrySession,
  type VaultOperations,
} from "../../../engine";
import {
  encodeObjectData,
  SOCKET_FILES,
  type GetObject,
  type PutBlockCommit,
} from "./socket-files";

type Operations = Pick<VaultOperations, "uploads" | "downloads" | "entries">;
type Request = PutBlockCommit | GetObject;

export function createSocketFiles({ uploads, downloads, entries }: Operations) {
  // The coordinator owns one pool for all sockets and both directions.
  // Never queue a received binary frame behind the normal message queue.
  const active = new Set<{ connectionId: string; abort: AbortController }>();

  async function publish(author: EntrySession, request: PutBlockCommit, signal: AbortSignal) {
    const { plan, body, mutation } = request;
    const rejection = rejectOversizedMetadata(mutation);
    // An oversized retry may still have a receipt from before the limit.
    // Allow receipt lookup but prevent any new reservation or storage PUT.
    return uploads
      .watchReservation(author, plan.transferId, async (current) => {
        const { result, hash } = await uploads.stageBlock(
          author,
          plan,
          plan.reuseRoot ? null : body,
          signal,
          {
            current: rejection ? () => false : current,
          },
        );
        if (result.phase === "open") {
          return {
            result: { status: "pending" as const, transferId: plan.transferId },
            broadcastCursor: null,
          };
        }
        // Even a replay must match both the upload plan and the exact encrypted metadata.
        const {
          results: [saved],
          broadcastCursor,
        } = await entries.commitBlock(author, mutation, {
          current,
          uploadHash: hash,
        });
        if (!saved) throw new Error("block commit returned no result");
        return { result: saved, broadcastCursor };
      })
      .catch((error: unknown) => {
        if (
          rejection &&
          error instanceof SyncCoordinatorApplicationError &&
          error.code === "upload_cancelled"
        ) {
          return { result: rejection, broadcastCursor: null };
        }
        // A revision can already be stale at reservation time, or become
        // stale before commit. Return the same rejection in both cases.
        if (!(error instanceof SyncCoordinatorApplicationError) || error.code !== "stale_revision")
          throw error;
        const { expectedBaseRevision, receivedBaseRevision, message } = error.details;
        if (
          typeof expectedBaseRevision !== "number" ||
          typeof receivedBaseRevision !== "number" ||
          typeof message !== "string"
        )
          throw error;
        return {
          broadcastCursor: null,
          result: {
            status: "rejected" as const,
            code: "stale_revision" as const,
            message,
            entryId: plan.entryId,
            mutationId: plan.mutationId,
            expectedBaseRevision,
            receivedBaseRevision,
          },
        };
      });
  }

  async function run(
    author: EntrySession & { connectionId: string },
    request: Request,
    send: (frame: ArrayBuffer, signal: AbortSignal) => Promise<boolean> | boolean,
  ) {
    if (active.size >= SOCKET_FILES.maxInFlight)
      throw new SyncCoordinatorApplicationError("transfer_busy");
    const task = { connectionId: author.connectionId, abort: new AbortController() };
    active.add(task);
    // The storage open deadline ends at the first response. Bound the
    // remainder too, so a stalled body cannot hold a socket slot forever.
    const timeout =
      request.type === "get_object" ? setTimeout(() => task.abort.abort(), 30_000) : undefined;
    try {
      if (request.type === "put_block_commit")
        return await publish(author, request, task.abort.signal);
      const { entryId, rootId, revision } = request;
      const { body, sizeBytes } = await downloads.get(
        author,
        {
          entryId,
          rootId,
          revision,
          objectId: rootId,
        },
        task.abort.signal,
        { kind: "block", maxBytes: SOCKET_FILES.maxCipherBytes },
      );
      const frame = await encodeObjectData(request, sizeBytes, body);
      if (!task.abort.signal.aborted) await send(frame, task.abort.signal);
    } finally {
      clearTimeout(timeout);
      active.delete(task);
    }
  }

  return {
    run,
    disconnect(connectionId: string) {
      for (const task of active) if (task.connectionId === connectionId) task.abort.abort();
    },
  };
}
