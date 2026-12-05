import type { SyncEngineContract } from "@synch/sync-engine";

// Backpressure: includes waiting, preparing, ready, and commit/apply in progress.
const MAX_OWNED_ENTRIES = 100;
const COMMIT_COALESCE_MS = 100;

/** Own entries until the consumer finishes committing and applying the batch. */
export async function* preparePushBatches<T extends { entryId: string }, U>({
  engine, timers, load, concurrency, prepare, shouldYield, dispose, hasWaitingReservations,
}: {
  engine: Pick<SyncEngineContract, "pushBatchSize">;
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };
  load: (limit: number, excluded: ReadonlySet<string>) => Promise<T[]>;
  concurrency: number;
  prepare: (item: T) => Promise<U>;
  shouldYield: () => boolean;
  dispose: (value: U) => void;
  hasWaitingReservations: () => boolean;
}): AsyncGenerator<U[]> {
  const owned = new Set<string>();
  const waiting: Array<{ item: T; index: number }> = [];
  const ready: Array<{ item: T; index: number; value: U }> = [];
  const jobs = new Set<Promise<void>>();
  const normalized = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const workerCount = Math.max(1, normalized);
  let nextIndex = 0;
  let stopped = false;
  let yielding = false;
  let sourceEmpty = false;
  let failure: { error: unknown } | undefined;
  let wake: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flushReady = false;

  function throwIfFailed(): void {
    if (failure) throw failure.error;
  }

  function updateAndCheckSupplyStop(): boolean {
    // Once requested, yielding remains active for the rest of this drain.
    yielding ||= shouldYield();
    return stopped || yielding;
  }

  function pump(): void {
    while (!updateAndCheckSupplyStop() && jobs.size < workerCount && waiting.length > 0) {
      const work = waiting.shift()!;
      const job = Promise.resolve().then(() => prepare(work.item)).then(
        (value) => {
          if (stopped) { dispose(value); return; }
          ready.push({ ...work, value });
          if (timer === undefined && !stopped) {
            timer = timers.setTimeout(() => {
              flushReady = true;
              wake?.();
            }, COMMIT_COALESCE_MS);
          }
        },
        (error: unknown) => {
          failure ??= { error };
          stopped = true;
        },
      ).finally(() => {
        jobs.delete(job);
        pump();
        wake?.();
      });
      jobs.add(job);
    }
  }

  try {
    while (true) {
      throwIfFailed();
      if (!updateAndCheckSupplyStop() && !sourceEmpty && owned.size < MAX_OWNED_ENTRIES) {
        const items = await load(MAX_OWNED_ENTRIES - owned.size, owned);
        // A pull can arrive during the store read. Do not start its results.
        if (!updateAndCheckSupplyStop()) {
          sourceEmpty = items.length === 0;
          for (const item of items) {
            owned.add(item.entryId);
            waiting.push({ item, index: nextIndex++ });
          }
          pump();
        }
      }
      throwIfFailed();
      const preparationFinished = jobs.size === 0 && (yielding || waiting.length === 0);
      const batchSize = engine.pushBatchSize({
        ready: ready.length,
        timerExpired: flushReady,
        preparationFinished,
        waitingForMemory: ready.length > 0 && hasWaitingReservations(),
      });
      if (batchSize > 0) {
        timers.clearTimeout(timer);
        timer = undefined;
        flushReady = false;
        ready.sort((left, right) => left.index - right.index);
        const batch = ready.splice(0, batchSize);
        try {
          yield batch.map(({ value }) => value);
        } finally {
          for (const { value } of batch) dispose(value);
        }
        for (const { item } of batch) owned.delete(item.entryId);
        sourceEmpty = false;
        continue;
      }
      if (preparationFinished && (yielding || sourceEmpty)) break;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  } finally {
    stopped = true;
    timers.clearTimeout(timer);
    // No cancellation is available on the blob client. Join started operations
    // before the caller disposes crypto or allows pull to mutate the store.
    // Return ready reservations before joining jobs that may be waiting for them.
    for (const { value } of ready.splice(0)) dispose(value);
    await Promise.all(jobs);
  }
}
