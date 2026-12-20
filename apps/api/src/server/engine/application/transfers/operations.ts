import {
  canonicalUpload,
  validPlan,
  type Declaration,
  type UploadPlan,
  type UploadQuery,
} from "../../domain/transfers/upload";
import { requireVaultSession } from "../access/vault-session";
import { hashRequest } from "../digest";
import type { BlobGc } from "../blobs/gc";
import { check, SyncCoordinatorApplicationError } from "../errors";
import type { MetadataBudget } from "../vault/metadata-budget";
import type { EngineRuntime } from "../ports/runtime";
import type { EntrySession } from "../ports/session";
import type { PendingPublications, ReservationCheck } from "./publications";
import type { TransferAdmissions, TransferOwner } from "./admission";
import { createBlockBatches } from "./block-batch";
import { withBufferedBlock, type BufferedBlock, type UploadBody } from "./ciphertext";
import { declareMembers, uploadStatus } from "./members";
import {
  beginUpload,
  cancelUpload,
  renewUpload,
  sealManifest,
  uploadReceipt,
  type ReservationWatch,
} from "./session";
import { createUploadStorage, type UploadStorageDependencies, type SessionAction } from "./storage";

type Dependencies = UploadStorageDependencies & {
  admissions: TransferAdmissions;
  publications: PendingPublications;
  budget?: MetadataBudget;
  runtime: Pick<EngineRuntime, "now" | "newId" | "reportError">;
  gc: Pick<BlobGc, "wake" | "reclaimForReservation">;
};

export function createUploadSessions(deps: Dependencies) {
  const { activity, runtime, unitOfWork, gc, publications } = deps;

  function execute<T>(author: EntrySession, action: SessionAction<T>) {
    return unitOfWork.run((stores) => {
      const quota = requireVaultSession(author, stores.state, deps.requireSessionAccess);
      return action({
        stores,
        quota,
        author,
        budget: deps.budget,
        now: runtime.now(),
        newId: runtime.newId,
      });
    });
  }

  function run<T>(
    author: EntrySession,
    action: SessionAction<T>,
    admission?: "during-quota-pause",
  ) {
    return activity.run(() => execute<T>(author, action), admission);
  }

  // A quota pause waits for admitted operations to finish. Release the
  // transaction and admission before requesting one, then recheck everything.
  async function reserve<T>(bytes: () => number, operation: () => T | Promise<T>) {
    let waited = false;
    try {
      return await activity.run((queued) => {
        waited = queued;
        return operation();
      });
    } catch (error) {
      if (waited || !(error instanceof SyncCoordinatorApplicationError)) throw error;
      const { sizeBytes, storageLimitBytes, maximumUsedBytes } = error.details;
      if (
        error.code === "quota_exceeded" &&
        typeof sizeBytes === "number" &&
        typeof storageLimitBytes === "number" &&
        sizeBytes <= storageLimitBytes
      ) {
        await gc.reclaimForReservation(sizeBytes);
      } else if (
        error.code === "metadata_capacity" &&
        deps.budget &&
        typeof maximumUsedBytes === "number" &&
        maximumUsedBytes >= 0
      ) {
        const round = gc.reclaimForReservation(bytes(), {
          maximumUsedBytes,
          usedBytes: deps.budget.usedBytes,
        });
        if (!round) throw error;
        await round;
      } else throw error;
      return activity.run(operation);
    }
  }

  const storage = createUploadStorage(deps, execute);

  async function begin(
    session: EntrySession,
    input: UploadPlan,
    signal: AbortSignal | undefined,
    watch: ReservationWatch,
  ) {
    const author = { ...session };
    check(validPlan(input), "invalid_upload");
    // Snapshot before hashing. No mutable caller buffers cross the await.
    const plan = {
      ...input,
      root: { ...input.root },
      checksum: input.checksum && new Uint8Array(input.checksum),
    };
    const hash = await hashRequest(canonicalUpload(plan));
    return reserve(
      () => (plan.reuseRoot ? 0 : plan.root.sizeBytes),
      async () => {
        check(!signal?.aborted, "upload_cancelled");
        const { result, created, rootGeneration } = execute(author, (ctx) =>
          beginUpload(ctx, plan, hash, watch.current),
        );
        if (created) publications.created(author, plan.transferId);
        if (created && !plan.reuseRoot) deps.notifyStorageStatusChanged();
        watch.reserved?.(result, () => execute(author, (ctx) => uploadReceipt(ctx, plan, hash)));
        // A replay can restore a lost alarm. Keep scheduler I/O inside the shutdown drain.
        if (result.phase !== "receipt") await gc.wake(author.vaultId);
        return { result, created, rootGeneration, plan, author, hash };
      },
    );
  }

  // The alarm and any quota retry can yield to cancellation and ID reuse.
  // Carry the original generation into the first storage inspection.
  async function stageUpload(
    session: EntrySession,
    input: UploadPlan,
    body: UploadBody | null,
    signal: AbortSignal | undefined,
    watch: ReservationWatch,
    buffered = false,
  ) {
    check(
      input.root.kind === "block" && (input.reuseRoot ? !body : body && input.checksum),
      "invalid_upload",
    );
    const { result, created, rootGeneration, plan, author, hash } = await begin(
      session,
      input,
      signal,
      watch,
    );
    if (result.phase !== "open") return { result, hash };
    check(rootGeneration && plan.checksum && body, "invalid_upload");
    const object = { ...plan.root, transferId: plan.transferId, checksum: plan.checksum };
    try {
      const stored = await storage.put(author, object, body, signal, {
        rootGeneration,
        discardOnMismatch: buffered && created,
      });
      return { result: stored, hash };
    } catch (error) {
      // Another writer can complete the same request during the alarm
      // wait or during a concurrent retry. Never recreate a lost transfer.
      if (
        !(error instanceof SyncCoordinatorApplicationError) ||
        (buffered && error.code === "checksum_mismatch")
      )
        throw error;
      const receipt = await run(author, (ctx) => uploadReceipt(ctx, plan, hash));
      if (!receipt) throw error;
      return { result: receipt, hash };
    }
  }

  async function stageBlock(
    session: EntrySession,
    plan: UploadPlan,
    block: BufferedBlock | null,
    signal: AbortSignal | undefined,
    watch: ReservationWatch,
  ) {
    if (!block) return stageUpload(session, plan, null, signal, watch);
    check(plan.checksum, "invalid_upload");
    const expected = { sizeBytes: plan.root.sizeBytes, checksum: plan.checksum };
    return withBufferedBlock(deps.blobStorage, block, expected, (source) =>
      stageUpload(session, plan, source, signal, watch, true),
    );
  }

  function start(
    session: EntrySession,
    input: UploadPlan,
    signal?: AbortSignal,
    current?: ReservationCheck,
  ) {
    const admit = async (valid: ReservationCheck) =>
      (await begin(session, input, signal, { current: valid })).result;
    return current ? admit(current) : watchReservation(session, input.transferId, admit);
  }

  function putBlock(
    session: EntrySession,
    input: UploadPlan,
    body: UploadBody,
    signal?: AbortSignal,
    stopped?: (id: string) => boolean,
  ) {
    return watchReservation(
      session,
      input.transferId,
      async (current) => (await stageUpload(session, input, body, signal, { current })).result,
      stopped,
    );
  }

  async function watchReservation<T>(
    author: EntrySession,
    id: string,
    action: (current: ReservationCheck) => Promise<T>,
    stopped?: (id: string) => boolean,
  ) {
    // Register synchronously with the lookup. Body I/O must not hold a
    // transaction or block a quota pause.
    check(!activity.isClosed, "not_found");
    // A cancelled replay can still return a durable receipt. Only the
    // reservation and publication paths must be blocked.
    if (stopped?.(id)) return action(() => false);
    const canCreate = execute(author, (ctx) => !ctx.stores.uploads.read(id));
    return watchExisting(author, id, action, canCreate);
  }

  async function watchExisting<T>(
    author: EntrySession,
    id: string,
    action: (current: ReservationCheck) => Promise<T>,
    canCreate = false,
  ) {
    const reservation = publications.track(author, id, canCreate);
    try {
      return await action(reservation.current);
    } finally {
      reservation.release();
    }
  }

  function declare(session: EntrySession, declaration: Declaration, current?: ReservationCheck) {
    // A GC retry must match the original declaration even when the
    // caller reuses a batch buffer while admission is paused.
    const author = { ...session };
    const input = { ...declaration, children: declaration.children.map((child) => ({ ...child })) };
    const bytes = () =>
      input.children.reduce(
        (sum, child) => sum + (child.intent === "new" ? child.sizeBytes : 0),
        0,
      );
    const admit = (valid: ReservationCheck) =>
      reserve(bytes, () => {
        const result = execute(author, (ctx) => {
          check(valid(), "upload_cancelled");
          return declareMembers(ctx, input);
        });
        if (!result.replay && input.children.some((child) => child.intent === "new"))
          deps.notifyStorageStatusChanged();
        return result;
      });
    return current ? admit(current) : watchExisting(author, input.transferId, admit);
  }

  const batches = createBlockBatches(
    stageBlock,
    (author) => {
      check(!activity.isClosed, "not_found");
      requireVaultSession(author, unitOfWork.stores.state, deps.requireSessionAccess);
    },
    runtime.scheduleTimer,
  );

  function invalidatePending(author: TransferOwner, transferId: string, expired: boolean) {
    deps.admissions.cancel(author, transferId);
    publications.cancel(author, transferId);
    batches.cancel(author, transferId, expired);
  }

  function cancel(author: EntrySession, transferId: string) {
    return activity.run(async () => {
      const changed = execute(author, (ctx) => cancelUpload(ctx, transferId));
      invalidatePending(author, transferId, false);
      if (changed) await gc.wake(author.vaultId);
      return changed;
    }, "during-quota-pause");
  }

  return {
    ...storage,
    begin: start,
    stageBlock,
    putBlock,
    declare,
    cancel,
    expireUpload: (owner: TransferOwner, id: string) => invalidatePending(owner, id, true),
    putBatch: batches.putBatch,
    watchReservation,
    watchExisting,
    status: (author: EntrySession, query: UploadQuery) =>
      run(author, (ctx) => uploadStatus(ctx, query)),
    renew: (author: EntrySession, id: string, current?: ReservationCheck) =>
      run(
        author,
        (ctx) => {
          check(!current || current(), "upload_cancelled");
          return renewUpload(ctx, id);
        },
        "during-quota-pause",
      ),
    seal: (author: EntrySession, id: string, current?: ReservationCheck) => {
      const admit = (valid: ReservationCheck) =>
        run(author, (ctx) => {
          check(valid(), "upload_cancelled");
          return sealManifest(ctx, id);
        });
      return current ? admit(current) : watchExisting(author, id, admit);
    },
  };
}
