import type { ReportError } from "../ports/runtime";
import type { BlobGc } from "../blobs/gc";
import type { HealthService } from "./health-service";
import { earliestGcDeadline } from "../../domain/blobs/gc-policy";
import type { CoordinatorStores } from "../ports/unit-of-work";
import { DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS } from "../../domain/vault-health/health-policy";
import type { MaintenanceRunner } from "../ports/maintenance";

export function runMaintenance(
	scheduler: Pick<MaintenanceRunner, "drain">,
	gc: Pick<BlobGc, "runGc">,
	health: Pick<HealthService, "flushSummary">,
	now: number,
): Promise<void> {
	return scheduler.drain({
		blob_gc: (now) => gc.runGc(undefined, { now, scheduleHealthFlush: true, scheduleNextGc: false }),
		health_summary_flush: (now) => health.flushSummary({ now, throwOnError: true }),
	}, now);
}

/** Save deadlines alongside the entry writes that created them. */
export function enqueueCommitMaintenance(stores: Pick<CoordinatorStores, "gc" | "maintenance">, now: number) {
	const gcAt = earliestGcDeadline(stores.gc.readGcDeadlines(now), now);
	if (gcAt !== null) stores.maintenance.enqueueEarlier("blob_gc", gcAt, now);
	stores.maintenance.enqueueEarlier("health_summary_flush", now + DEFAULT_HEALTH_SUMMARY_FLUSH_DELAY_MS, now);
}

/** A failed runtime wake-up cannot undo a committed batch. Startup also arms durable jobs. */
export async function wakeCommittedMaintenance(ensureArmed: () => Promise<void>, vaultId: string, reportError: ReportError) {
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			await ensureArmed();
			return;
		} catch (error) {
			if (attempt === 2) reportError("[sync-coordinator] could not arm committed maintenance", { vaultId, error });
		}
	}
}
