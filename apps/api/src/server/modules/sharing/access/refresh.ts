import type { RefreshTask, SharingStore } from "../storage/contracts";

export interface SharingInvalidator {
  refreshSharingAccess(vaultId: string): Promise<void>;
}

type RefreshQueue = Pick<SharingStore, "refreshes" | "finishRefresh" | "deferRefreshes">;

/** Failed work stays durable until a later request or scheduled retry succeeds. */
export async function flushSharingRefreshes(
  store: RefreshQueue,
  invalidator: SharingInvalidator,
): Promise<boolean> {
  const tasks = await store.refreshes();
  const complete = await deliverSharingRefreshes(tasks, store, invalidator);
  if (!complete) {
    // A failed reschedule still leaves the original work queued.
    await store
      .deferRefreshes(tasks)
      .catch((error) => console.error("sharing refresh deferral failed", error));
  }
  return complete;
}

export async function deliverSharingRefreshes(
  tasks: RefreshTask[],
  store: Pick<SharingStore, "finishRefresh">,
  invalidator: SharingInvalidator,
): Promise<boolean> {
  let complete = true;
  for (const task of tasks) {
    try {
      await invalidator.refreshSharingAccess(task.vaultId);
      // A newer change queued during the refresh must survive this completion.
      await store.finishRefresh(task.vaultId, task.revision);
    } catch (error) {
      complete = false;
      console.error("sharing refresh retry pending", { vaultId: task.vaultId, error });
    }
  }
  return complete;
}

export class SharingRefreshService {
  constructor(
    private readonly store: RefreshQueue & Pick<SharingStore, "pruneExpiredRequests">,
    private readonly invalidator: SharingInvalidator,
  ) {}

  async flush(): Promise<boolean> {
    await this.store.pruneExpiredRequests();
    return flushSharingRefreshes(this.store, this.invalidator);
  }
}
