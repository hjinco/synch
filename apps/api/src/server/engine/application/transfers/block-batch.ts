import { BLOCK_PUT_BATCH } from "../../domain/blobs/v3-objects";
import type { UploadPlan } from "../../domain/transfers/upload";
import {
  check,
  StaleSocketSessionError,
  SyncCoordinatorApplicationError,
  VaultAccessError,
} from "../errors";
import type { ScheduleTimer } from "../ports/runtime";
import type { EntrySession } from "../ports/session";
import type { BufferedBlock } from "./ciphertext";
import type { TransferOwner } from "./admission";
import type { ReadUploadReceipt, ReservationWatch, UploadStage } from "./session";

const ADMISSION_TIMEOUT_MS = 30_000;
// Backpressure for one request. Do not read the whole batch into queued writes.
const WINDOW_BYTES = 1024 * 1024;

type Item = {
  plan: UploadPlan & { checksum: Uint8Array };
  read: () => Promise<BufferedBlock>;
  release?(): void;
};
type ReadBatch = (signal: AbortSignal) => Promise<Item[]>;
type StageBlock = (
  author: EntrySession,
  plan: UploadPlan,
  body: BufferedBlock,
  signal: AbortSignal,
  watch: ReservationWatch,
) => Promise<{ result: UploadStage }>;

type Outcome =
  | { status: "sealed" | "pending"; expiresAt: number }
  | { status: "receipt"; revision: number; cursor: number }
  | { status: "rejected"; code: string }
  | { status: "not_attempted" };

function outcome(stage: UploadStage): Outcome {
  if (stage.phase === "receipt")
    return { status: "receipt", revision: stage.revision, cursor: stage.cursor };
  return { status: stage.phase === "sealed" ? "sealed" : "pending", expiresAt: stage.expiresAt };
}

class BlockBatch {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private readonly stopped = Promise.withResolvers<void>();
  private readonly cancelled = new Set<string>();
  private readonly expired = new Set<string>();
  private readonly results = new Map<string, Outcome>();
  private readonly receipts = new Map<string, ReadUploadReceipt>();
  private stopAdmission = false;

  constructor(
    readonly author: EntrySession,
    private readonly stage: StageBlock,
  ) {}

  get admitted() {
    return this.receipts.size > 0;
  }

  // DELETE may arrive while IDs are still in transit or queued. Bound
  // bookkeeping even before the frame is available to filter cancellations.
  cancel(author: TransferOwner, id: string, expired: boolean) {
    if (this.author.userId !== author.userId || this.author.localVaultId !== author.localVaultId)
      return;
    // One GC pass can retire more IDs than fit in a request. While the
    // body is in transit, keep those separate from explicit cancellations.
    if (!this.results.size && expired) {
      this.expired.add(id);
    } else if (
      this.results.size ? this.results.has(id) : this.cancelled.size <= BLOCK_PUT_BATCH.maxItems
    ) {
      this.cancelled.add(id);
    }
  }

  // Stop admission and queued writes. Pinned writes still settle under
  // the ordinary generation check, recovery alarm and shutdown drain.
  readonly stop = () => {
    this.controller.abort();
    this.stopped.resolve();
  };

  private async stageItem(
    plan: Item["plan"],
    body: BufferedBlock,
    watch: ReservationWatch,
    drainEarlier?: () => Promise<void>,
  ) {
    const stage = () => this.stage(this.author, plan, body, this.signal, watch);
    if (body instanceof Uint8Array) return stage();
    for (;;) {
      try {
        return await stage();
      } catch (error) {
        if (
          !(error instanceof SyncCoordinatorApplicationError) ||
          error.code !== "quota_exceeded" ||
          this.signal.aborted ||
          this.receipts.has(plan.transferId)
        )
          throw error;
        if (!drainEarlier) {
          // Corrupt items must not stop smaller siblings on quota.
          await body.verifyWithoutPut();
          throw error;
        }
        // Earlier R2 writes can release tentative reservations on
        // BadDigest. Retry admission once after those writes settle.
        await drainEarlier();
        drainEarlier = undefined;
        if (this.signal.aborted) throw error;
      }
    }
  }

  private async upload(
    { plan, read }: Item,
    ready: () => void,
    drainEarlier?: () => Promise<void>,
  ) {
    const { transferId } = plan;
    try {
      const body = await read();
      if (this.signal.aborted) return;
      // A replay may still be checking its bytes on the Worker when the
      // batch times out. Never report an unverified seal or receipt.
      let verified = body instanceof Uint8Array;
      const { result } = await this.stageItem(
        plan,
        body,
        {
          current: () => !this.cancelled.has(transferId),
          reserved: (initial, readReceipt) => {
            this.receipts.set(transferId, () => (verified ? readReceipt() : null));
            if (verified || initial.phase === "open")
              this.results.set(transferId, outcome(initial));
            ready();
          },
        },
        drainEarlier,
      );
      verified = true;
      this.results.set(transferId, outcome(result));
    } catch (error) {
      if (this.signal.aborted) return;
      if (
        !(error instanceof SyncCoordinatorApplicationError) ||
        ["not_found", "vault_mismatch", "sync_paused"].includes(error.code)
      )
        throw error;
      this.results.set(transferId, { status: "rejected", code: error.code });
      if (error.code === "invalid_batch" && !this.admitted) throw error;
      if (error.code === "quota_exceeded" || error.code === "invalid_batch")
        this.stopAdmission = true;
    }
  }

  async read(read: ReadBatch) {
    // The reader may still be waiting on a remote Worker when the
    // deadline fires. Don't admit a late frame.
    const items = await Promise.race([read(this.signal), this.stopped.promise]);
    check(items && !this.signal.aborted, "batch_timeout");
    return items;
  }

  async run(items: Item[], progress: () => void, stopped?: (id: string) => boolean) {
    check(this.cancelled.size <= BLOCK_PUT_BATCH.maxItems, "batch_busy");
    for (const { plan } of items) {
      this.results.set(plan.transferId, { status: "not_attempted" });
      if (this.expired.has(plan.transferId) || stopped?.(plan.transferId))
        this.cancelled.add(plan.transferId);
    }
    this.expired.clear();
    const writes = new Set<Promise<void>>();
    const drain = async () => {
      await Promise.race([Promise.all(writes), this.stopped.promise]);
    };
    let pendingBytes = 0;
    // Reservations follow request order. Release the next item as soon as
    // its predecessor has reserved space, overlapping only the actual I/O.
    for (const item of items) {
      const size = item.plan.root.sizeBytes;
      while (!this.signal.aborted && pendingBytes + size > WINDOW_BYTES) {
        await Promise.race([...writes, this.stopped.promise]);
      }
      if (this.signal.aborted || this.stopAdmission) break;
      progress();
      pendingBytes += size;
      const ready = Promise.withResolvers<void>();
      // Only admitted writes belong to the set. A quota retry can
      // wait for its predecessors without waiting for itself.
      const write: Promise<void> = this.upload(
        item,
        () => {
          writes.add(write);
          ready.resolve();
        },
        writes.size ? drain : undefined,
      )
        .catch(this.stopped.reject)
        .finally(() => {
          item.release?.();
          pendingBytes -= size;
          writes.delete(write);
          ready.resolve();
        });
      await Promise.race([ready.promise, this.stopped.promise]);
    }
    await drain();
  }

  // A commit may have won the race with cancellation or cleanup while
  // another item was writing. Only a matching receipt proves publication.
  private resultFor(transferId: string): Outcome {
    const result = this.results.get(transferId)!;
    if (
      !this.cancelled.has(transferId) ||
      (result.status !== "sealed" && result.status !== "pending")
    )
      return result;
    try {
      const receipt = this.receipts.get(transferId)?.();
      return receipt ? outcome(receipt) : { status: "rejected", code: "upload_cancelled" };
    } catch (error) {
      if (
        error instanceof SyncCoordinatorApplicationError &&
        ["upload_conflict", "upload_forbidden"].includes(error.code)
      ) {
        return { status: "rejected", code: error.code };
      }
      throw error;
    }
  }

  finish(items: Item[]) {
    return items.map(({ plan: { transferId, mutationId } }) => {
      return { transferId, mutationId, ...this.resultFor(transferId) };
    });
  }
}

export function createBlockBatches(
  stage: StageBlock,
  checkAccess: (author: EntrySession) => void,
  schedule: ScheduleTimer,
) {
  const active = new Set<BlockBatch>();

  async function putBatch(
    session: EntrySession,
    read: ReadBatch,
    request: AbortSignal,
    stopped?: (id: string) => boolean,
  ) {
    check(!request.aborted, "upload_cancelled");
    const batch = new BlockBatch({ ...session }, stage);
    active.add(batch);
    let clear = schedule(batch.stop, ADMISSION_TIMEOUT_MS);
    const progress = () => {
      clear();
      clear = schedule(batch.stop, ADMISSION_TIMEOUT_MS);
    };
    request.addEventListener("abort", batch.stop, { once: true });
    try {
      const items = await batch.read(read);
      checkAccess(batch.author);
      await batch.run(items, progress, stopped);
      check(!batch.signal.aborted || batch.admitted, "batch_timeout");
      checkAccess(batch.author);
      return batch.finish(items);
    } catch (error) {
      // A transport may automatically replay a 401. After admission the
      // client must reconcile by ID under fresh authorization instead.
      if (batch.admitted && error instanceof StaleSocketSessionError) {
        throw new VaultAccessError(403, "vault_access_denied", "batch authorization expired");
      }
      if (batch.signal.aborted && !batch.admitted) {
        throw new SyncCoordinatorApplicationError(
          request.aborted ? "upload_cancelled" : "batch_timeout",
        );
      }
      throw error;
    } finally {
      batch.stop();
      clear();
      request.removeEventListener("abort", batch.stop);
      active.delete(batch);
    }
  }

  return {
    putBatch,
    cancel(author: TransferOwner, id: string, expired: boolean) {
      for (const batch of active) batch.cancel(author, id, expired);
    },
  };
}
