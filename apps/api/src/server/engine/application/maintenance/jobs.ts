import { GC_QUIET_MS } from "../../domain/blobs/gc-policy";
import type { MaintenanceJobKey } from "../../domain/vault-health/deadlines";
import type { ReportError } from "../ports/runtime";
import type { BlobGc } from "../blobs/gc";
import type { HealthService } from "./health-service";
import type { CoordinatorStores } from "../ports/unit-of-work";
import { DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS } from "../../domain/vault-health/health-policy";
import type { VaultConnections } from "../ports/session";
import type { MaintenanceJobHandler, MaintenanceRunner } from "../ports/maintenance";

// Only a newly requested GC deadline needs the quiet window. A running job
// computes its own continuation deadline, including any new vault activity.
export function initialJobDeadline(key: MaintenanceJobKey, dueAt: number, now: number) {
  return key === "blob_gc" ? Math.max(now + GC_QUIET_MS, dueAt) : dueAt;
}

export function runMaintenance(
  scheduler: Pick<MaintenanceRunner, "drain">,
  gc: Pick<BlobGc, "runScheduledGc">,
  health: Pick<HealthService, "runScheduledFlush">,
  sockets: Pick<VaultConnections, "listSocketSessions">,
  readTime: () => number,
  recoverWrites: MaintenanceJobHandler,
): Promise<void> {
  return scheduler.drain(
    {
      // Compute the next deadline synchronously with the durable job update.
      // An idle Cloudflare socket can otherwise answer heartbeats indefinitely.
      socket_expiry: async (now) => () => {
        let next: number | null = null;
        for (const { close, session } of sockets.listSocketSessions()) {
          if (session.authExpiresAt > now) {
            next = Math.min(next ?? Infinity, session.authExpiresAt);
          } else {
            close(1012, "refresh sync credentials");
          }
        }
        return next;
      },
      blob_gc: gc.runScheduledGc,
      blob_io: recoverWrites,
      health_summary_flush: (now) => health.runScheduledFlush(now),
    },
    readTime,
  );
}

/** Save deadlines alongside the entry writes that created them. */
export function enqueueCommitMaintenance(
  stores: Pick<CoordinatorStores, "maintenance">,
  now: number,
  gcAt: number | null,
) {
  if (gcAt !== null) stores.maintenance.enqueueEarlier("blob_gc", gcAt, now);
  stores.maintenance.enqueueEarlier(
    "health_summary_flush",
    now + DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS,
    now,
  );
}

/** A failed runtime wake-up cannot undo a committed batch. Startup also arms durable jobs. */
export async function wakeCommittedMaintenance(
  ensureArmed: () => Promise<void>,
  vaultId: string,
  reportError: ReportError,
) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await ensureArmed();
      return;
    } catch (error) {
      if (attempt === 2)
        reportError("[sync-coordinator] could not arm committed maintenance", { vaultId, error });
    }
  }
}
