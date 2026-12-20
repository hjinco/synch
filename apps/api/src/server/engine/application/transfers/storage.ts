import type { EngineRuntime } from "../ports/runtime";
import type { BlobObjectKeyBuilder, CiphertextStorage } from "../ports/blob-objects";
import type { EntrySession } from "../ports/session";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { PendingWrite } from "../ports/v3-object-store";
import type { VaultActivity } from "../vault/activity";
import { check } from "../errors";
import type { Context, TransferStores } from "./session";
import { inspectObject, writeStatus, type UploadObject } from "./writes";
import {
  probeCiphertext,
  withPreparedUpload,
  withStorageDeadline,
  type UploadBody,
  type UploadSource,
  type WriteOutcome,
} from "./ciphertext";
import { pinWrite, postpone, settleWrite, type DigestRollback } from "./settlement";
import { UploadLocks } from "./upload-locks";

const PROBE_BUDGET_MS = 10_000;
// Leave time for the stream's final write deadline before giving up on
// the RPC acknowledgement and falling back to durable recovery.
const REMOTE_PUT_MS = 60_000;
const MAX_PROBES = 100;

export type UploadStorageDependencies = {
  notifyStorageStatusChanged: () => void;
  requireSessionAccess: (author: EntrySession) => void;
  unitOfWork: CoordinatorUnitOfWork<keyof TransferStores>;
  activity: VaultActivity;
  runtime: Pick<EngineRuntime, "createSha256" | "now" | "reportError" | "scheduleTimer">;
  blobStorage: CiphertextStorage;
  objectKeyBuilder: Pick<BlobObjectKeyBuilder, "blobObjectKey">;
  gc: { wake(vaultId: string): Promise<void> };
};

export type SessionAction<T> = (ctx: Context) => T extends PromiseLike<unknown> ? never : T;
type Execute = <T>(author: EntrySession, action: SessionAction<T>) => T;

export function createUploadStorage(deps: UploadStorageDependencies, execute: Execute) {
  const { activity, unitOfWork, runtime, objectKeyBuilder, blobStorage, gc } = deps;
  const running = new Map<string, PendingWrite>();
  const locks = new UploadLocks();

  function key(vaultId: string, write: Pick<PendingWrite, "blobId" | "kind" | "generation">) {
    return objectKeyBuilder.blobObjectKey(vaultId, write.blobId, write);
  }

  function failed(error: unknown): WriteOutcome {
    runtime.reportError("[sync-coordinator] ciphertext storage outcome uncertain", { error });
    return "unknown";
  }

  function probe(target: string, write: PendingWrite, timeoutMs: number) {
    return withStorageDeadline(runtime.scheduleTimer, timeoutMs, (signal) =>
      probeCiphertext(blobStorage, runtime.createSha256(), target, write, signal),
    );
  }

  async function store(
    target: string,
    write: PendingWrite,
    source: UploadSource,
    checksum: Uint8Array<ArrayBuffer>,
  ) {
    const put = () =>
      "put" in source
        ? source.put(target, write.sizeBytes, checksum)
        : blobStorage.putCiphertext(target, source, checksum);
    // An in-flight local rename must drain before recovery can trust absence.
    const result =
      "put" in source && !blobStorage.authoritativeAbsence
        ? await withStorageDeadline(runtime.scheduleTimer, REMOTE_PUT_MS, put)
        : await put();
    return result === "verify" ? probe(target, write, PROBE_BUDGET_MS) : result;
  }

  async function dispatch(
    author: EntrySession,
    target: string,
    write: PendingWrite,
    source: UploadSource,
    checksum: Uint8Array<ArrayBuffer>,
    onBadDigest: DigestRollback,
  ) {
    running.set(write.generation, write);
    try {
      const [outcome] = await Promise.all([
        store(target, write, source, checksum).catch(failed),
        gc.wake(author.vaultId),
      ]);
      // Leave ambiguous writes pinned for their first scheduled probe.
      if (outcome === "unknown") return "pending";
      const result = unitOfWork.run((stores) =>
        settleWrite(
          stores,
          write,
          outcome,
          runtime.now(),
          () => deps.requireSessionAccess(author),
          onBadDigest,
        ),
      );
      if (result === "checksum_mismatch" && onBadDigest === "discard")
        deps.notifyStorageStatusChanged();
      check(result !== "checksum_mismatch", "checksum_mismatch");
      if (result === "abandoned" || result === "mismatch") await gc.wake(author.vaultId);
      check(result !== "mismatch", "stored_object_mismatch");
      check(result !== "absent", "object_write_failed");
      check(result !== "stale", "invalid_object");
      return result;
    } finally {
      running.delete(write.generation);
    }
  }

  async function put(
    session: EntrySession,
    request: UploadObject,
    body: UploadBody,
    signal?: AbortSignal,
    block?: { rootGeneration: string; discardOnMismatch: boolean },
  ) {
    const author = { ...session };
    try {
      check(request.checksum.length === 32, "invalid_object");
      const input = { ...request, checksum: new Uint8Array(request.checksum) };
      return await activity.run(async () => {
        check(!signal?.aborted, "upload_cancelled");
        const { identity, existing: initial } = execute(author, (ctx) => inspectObject(ctx, input));
        check(!block || identity.rootGeneration === block.rootGeneration, "invalid_object");
        const status = (changed: boolean) =>
          execute(author, (ctx) => writeStatus(ctx, input, identity, changed));
        if (initial) {
          if (initial.objectState === "live") return initial;
          await gc.wake(author.vaultId);
          return status(false);
        }
        return locks.run(
          identity.generation,
          async (waited) => {
            if (waited) {
              check(!activity.isClosed, "not_found");
              const existing = execute(
                author,
                (ctx) => inspectObject(ctx, input, identity).existing,
              );
              if (existing) return existing;
            }
            const target = key(author.vaultId, { ...input, generation: identity.generation });
            return withPreparedUpload(blobStorage, target, body, input, signal, async (source) => {
              // Reading the body can outlive authorization or an allocation.
              const reservation = execute(author, (ctx) => {
                const { existing, hasChecksum } = inspectObject(ctx, input, identity);
                if (existing) return { existing };
                // Checksums and the pending-I/O index can grow after declaration.
                // Reject before dispatch, never during settlement or recovery.
                const pending = pinWrite(ctx.stores, { ...input, ...identity, startedAt: ctx.now });
                ctx.budget?.verify(ctx.author.vaultId);
                return { pending, hasChecksum };
              });
              if (reservation.existing) return reservation.existing;
              const onBadDigest = block?.discardOnMismatch
                ? "discard"
                : reservation.hasChecksum
                  ? "retain"
                  : "reset";
              const result = await dispatch(
                author,
                target,
                reservation.pending,
                source,
                input.checksum,
                onBadDigest,
              );
              return status(result === "stored");
            });
          },
          signal,
        );
      });
    } finally {
      if ("locked" in body && !body.locked) void body.cancel().catch(() => {});
    }
  }

  async function recoverWrites(now: number) {
    const { objects, state } = unitOfWork.stores;
    const vaultId = state.readVaultId();
    if (!vaultId) return null;
    // Share a single deadline across this pass so other jobs get a turn.
    const deadline = runtime.now() + PROBE_BUDGET_MS;
    for (const write of objects.dueWrites(now, MAX_PROBES)) {
      const remaining = deadline - runtime.now();
      if (activity.isClosed || remaining <= 0) break;
      const active = running.get(write.generation);
      if (active) {
        // Move both sides of the fence together, without yielding. A
        // slow local rename must never be mistaken for a missing object.
        const next = unitOfWork.run((stores) => postpone(stores, write, runtime.now()));
        if (next !== null) active.ioUntil = next;
        continue;
      }
      const outcome = await probe(key(vaultId, write), write, remaining).catch(failed);
      unitOfWork.run((stores) => settleWrite(stores, write, outcome, runtime.now()));
    }
    // Read the index head immediately before the scheduler updates its job.
    return () => {
      const next = objects.nextWriteAt();
      return next === null ? null : Math.max(next, runtime.now() + 1_000);
    };
  }

  // Called only after admission closes and local I/O drains. A remote PUT
  // may still finish after a lost response. Each generation has one writer,
  // so a positive HEAD proves it finished, even if the bytes are corrupt.
  async function drainWritesForPurge(vaultId: string) {
    if (blobStorage.authoritativeAbsence) return;
    const { objects } = unitOfWork.stores;
    const deadline = runtime.now() + PROBE_BUDGET_MS;
    for (const write of objects.dueWrites(Number.MAX_SAFE_INTEGER, MAX_PROBES)) {
      const remaining = deadline - runtime.now();
      if (remaining <= 0) break;
      const exists = await withStorageDeadline(runtime.scheduleTimer, remaining, (signal) =>
        blobStorage.exists(key(vaultId, write), signal),
      );
      // Record progress before deleting any keys. A retry after a partial
      // prefix deletion must not mistake our DELETE for an unfinished PUT.
      if (exists) objects.clearWrite(write.blobId, write.generation, write.ioUntil);
    }
    check(objects.nextWriteAt() === null, "object_write_pending");
  }

  return { put, recoverWrites, drainWritesForPurge };
}
