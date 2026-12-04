import type { BlobGc } from "../blobs/gc";
import type { HealthService } from "./health-service";
import type { MaintenanceRunner } from "./scheduler";

export function runMaintenance(
	scheduler: MaintenanceRunner,
	gc: Pick<BlobGc, "runGc">,
	health: Pick<HealthService, "flushSummary">,
): Promise<void> {
	return scheduler.drain({
		blob_gc: (now) => gc.runGc(undefined, { now, scheduleHealthFlush: true, scheduleNextGc: false }),
		health_summary_flush: (now) => health.flushSummary({ now, throwOnError: true }),
	});
}
