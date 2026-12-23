import type { RefreshTask, SharingStore } from "../storage/contracts";
import { REFRESH_BATCH_SIZE } from "../storage/refresh";

export const DEFAULT_REFRESH_CONCURRENCY = 8;
export const DEFAULT_MAINTENANCE_MAX_BATCHES = 10;

export interface SharingInvalidator {
  refreshSharingAccess(vaultId: string): Promise<void>;
}

type RefreshQueue = Pick<SharingStore, "refreshes" | "finishRefreshes" | "deferRefreshes">;

type DeliveryResult = {
  complete: boolean;
  succeeded: number;
};

type BatchFlushResult = DeliveryResult & {
  fetched: number;
};

async function deliverSharingRefreshBatch(
  tasks: RefreshTask[],
  store: Pick<SharingStore, "finishRefreshes">,
  invalidator: SharingInvalidator,
  concurrency = DEFAULT_REFRESH_CONCURRENCY,
): Promise<DeliveryResult> {
  if (tasks.length === 0) return { complete: true, succeeded: 0 };
  let complete = true;
  let nextIndex = 0;
  const succeeded: RefreshTask[] = [];
  const workerCount = Math.min(Math.max(1, concurrency), tasks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < tasks.length) {
        const task = tasks[nextIndex++];
        try {
          await invalidator.refreshSharingAccess(task.vaultId);
          succeeded.push(task);
        } catch (error) {
          complete = false;
          console.error("sharing refresh retry pending", { vaultId: task.vaultId, error });
        }
      }
    }),
  );
  if (succeeded.length > 0) {
    try {
      // A newer change queued during the refresh must survive this completion.
      await store.finishRefreshes(succeeded);
    } catch (error) {
      complete = false;
      console.error("sharing refresh completion failed", { count: succeeded.length, error });
      return { complete, succeeded: 0 };
    }
  }
  return { complete, succeeded: succeeded.length };
}

async function flushSharingRefreshBatch(
  store: RefreshQueue,
  invalidator: SharingInvalidator,
  options?: { organizationId?: string; concurrency?: number },
): Promise<BatchFlushResult> {
  const tasks = await store.refreshes(options?.organizationId);
  if (tasks.length === 0) return { fetched: 0, complete: true, succeeded: 0 };
  const result = await deliverSharingRefreshBatch(tasks, store, invalidator, options?.concurrency);
  if (!result.complete) {
    // A failed reschedule still leaves the original work queued.
    await store
      .deferRefreshes(tasks)
      .catch((error) => console.error("sharing refresh deferral failed", error));
  }
  return { fetched: tasks.length, ...result };
}

/** Failed work stays durable until a later request or scheduled retry succeeds. */
export async function flushSharingRefreshes(
  store: RefreshQueue,
  invalidator: SharingInvalidator,
  options?: { organizationId?: string; concurrency?: number },
): Promise<boolean> {
  const result = await flushSharingRefreshBatch(store, invalidator, options);
  if (!result.complete) return false;
  if (options?.organizationId !== undefined && result.fetched >= REFRESH_BATCH_SIZE) {
    return (await store.refreshes(options.organizationId)).length === 0;
  }
  return true;
}

/** Drains queued refreshes across bounded batches during scheduled maintenance. */
export async function drainSharingRefreshes(
  store: RefreshQueue,
  invalidator: SharingInvalidator,
  maxBatches = DEFAULT_MAINTENANCE_MAX_BATCHES,
): Promise<boolean> {
  let complete = true;
  for (let batch = 0; batch < maxBatches; batch++) {
    const result = await flushSharingRefreshBatch(store, invalidator);
    if (!result.complete) {
      complete = false;
    }
    if (result.fetched < REFRESH_BATCH_SIZE || result.succeeded === 0) {
      return complete;
    }
  }
  return false;
}

export async function deliverSharingRefreshes(
  tasks: RefreshTask[],
  store: Pick<SharingStore, "finishRefreshes">,
  invalidator: SharingInvalidator,
  concurrency = DEFAULT_REFRESH_CONCURRENCY,
): Promise<boolean> {
  const result = await deliverSharingRefreshBatch(tasks, store, invalidator, concurrency);
  return result.complete;
}

export class SharingRefreshService {
  constructor(
    private readonly store: RefreshQueue,
    private readonly invalidator: SharingInvalidator,
  ) {}

  async deliver(tasks: RefreshTask[]): Promise<boolean> {
    return deliverSharingRefreshes(tasks, this.store, this.invalidator);
  }

  async flushOrganization(organizationId: string): Promise<boolean> {
    return flushSharingRefreshes(this.store, this.invalidator, { organizationId });
  }

  async flush(): Promise<boolean> {
    return flushSharingRefreshes(this.store, this.invalidator);
  }
}
