import { wakeCommittedMaintenance } from "../maintenance/jobs";
import type { BlobDeletion } from "./deletion";
import { SyncCoordinatorApplicationError } from "../errors";
import type { EngineRuntime } from "../ports/runtime";
import {
  GC_CONTINUE_AFTER_MS,
  GC_POLICY_RECHECK_MS,
  GC_QUIET_MS,
  type GcPassResult,
} from "../../domain/blobs/gc-policy";
import { createQuotaReclaimer } from "./pressure";
import type { VaultActivity } from "../vault/activity";
import type { CoordinatorStores } from "../ports/unit-of-work";
import type { MaintenanceRunner, MaintenanceScheduler } from "../ports/maintenance";
import type { StorageChangeNotifications } from "../ports/health-store";

type Trigger = "idle" | "manual" | "pressure";

class BlobObjectBatchDeleteError extends Error {
  readonly name = "BlobObjectBatchDeleteError";

  constructor(readonly failedKeys: readonly string[]) {
    super("blob_object_batch_delete_failed");
  }
}

type Dependencies = {
  deletion: Pick<BlobDeletion, "collectBatch">;
  runtime: Pick<EngineRuntime, "now" | "reportError" | "scheduleTimer">;
  activity: VaultActivity;
  stores: Pick<CoordinatorStores, "gc" | "state">;
  maintenanceScheduler: MaintenanceScheduler & Pick<MaintenanceRunner, "ensureArmed">;
  healthService: StorageChangeNotifications;
  mayCollect: (vaultId: string) => Promise<boolean>;
};

export type BlobGc = ReturnType<typeof createBlobGc>;

export function createBlobGc({
  runtime,
  deletion,
  stores,
  maintenanceScheduler,
  healthService,
  mayCollect,
  activity,
}: Dependencies) {
  const { now: readTime, reportError } = runtime;
  let active: Promise<GcPassResult> | undefined;

  const reclaimForReservation = createQuotaReclaimer({
    activity,
    runtime,
    state: stores.state,
    hasWork: (now) => active !== undefined || readNextGcAt(now) === now,
    collect: (deadline) => collect("pressure", deadline),
  });

  function wake(vaultId: string) {
    return wakeCommittedMaintenance(() => maintenanceScheduler.ensureArmed(), vaultId, reportError);
  }

  function readNextGcAt(now = readTime()) {
    return stores.gc.nextDeadline(now);
  }

  function scheduleNow(now = readTime()) {
    return maintenanceScheduler.defer("blob_gc", now, now);
  }

  // Share the work, but let each caller decide when it can run again.
  // An idle delay must never become the retry deadline for a reservation.
  function collect(trigger: Trigger, deadline = Infinity) {
    active ??= collectDue(trigger, deadline).finally(() => {
      active = undefined;
    });
    return active;
  }

  function idleGcAt(now: number) {
    return activity.lastActiveAt(now) + GC_QUIET_MS;
  }

  async function collectDue(trigger: Trigger, deadline: number): Promise<GcPassResult> {
    const vaultId = stores.state.readVaultId();
    if (!vaultId) return "disabled";
    const start = readTime();
    if (trigger === "idle" && idleGcAt(start) > start) return "busy";
    if (activity.isClosed) return "busy";
    // A released or renewed lease can leave an early alarm behind.
    // Recompute the continuation without contacting the policy service.
    if (trigger === "idle" && readNextGcAt(start) !== start) return "busy";
    if (!(await mayCollect(vaultId))) return "disabled";

    // Policy verification may have yielded to a foreground operation or timeout.
    const now = readTime();
    if (activity.isClosed || now >= deadline) return "busy";
    if (trigger === "idle" && idleGcAt(now) > now) return "busy";
    const retryBefore = trigger === "manual" ? Number.MAX_SAFE_INTEGER : now;
    const { deleted, failedKeys } = await deletion.collectBatch(vaultId, now, retryBefore);
    if (deleted) healthService.notifyStorageStatusChanged();
    if (failedKeys.length) throw new BlobObjectBatchDeleteError(failedKeys);
    if (activity.isClosed) return "busy";
    stores.state.recordGcCompleted(now);
    // Coalesce the expensive aggregate while more pages are due.
    if (readNextGcAt(now) === now) await healthService.scheduleSummaryFlush(now);
    else await maintenanceScheduler.defer("health_summary_flush", now, now);
    return "completed";
  }

  function nextDeadline(result: GcPassResult, trigger: "idle" | "manual") {
    // Shutdown still needs the durable continuation. Vault purge clears jobs
    // together with the rest of the vault after maintenance drains.
    const now = readTime();
    const due = readNextGcAt(now);
    if (due === null) return null;
    if (result === "disabled") return Math.max(due, now + GC_POLICY_RECHECK_MS);
    if (trigger === "manual") return due;
    return Math.max(due, now + GC_CONTINUE_AFTER_MS, idleGcAt(now));
  }

  async function runScheduledGc() {
    const result = await collect("idle");
    // Read after any concurrent writes, just before updating the durable job.
    return () => nextDeadline(result, "idle");
  }

  async function runGc(vaultId?: string): Promise<number | null> {
    if (activity.isClosed) return null;
    const stored = stores.state.readVaultId();
    if (vaultId !== undefined && stored !== null && vaultId !== stored) {
      throw new SyncCoordinatorApplicationError("vault_mismatch");
    }
    let result = await collect("manual");
    if (result === "busy" && !activity.isClosed) result = await collect("manual");
    if (activity.isClosed) return null;
    const next = nextDeadline(result, "manual");
    if (next !== null) await maintenanceScheduler.defer("blob_gc", next, readTime());
    return next;
  }

  return {
    readNextGcAt,
    scheduleNow,
    runGc,
    runScheduledGc,
    reclaimForReservation,
    wake,
    get activePass() {
      return active;
    },
  };
}
