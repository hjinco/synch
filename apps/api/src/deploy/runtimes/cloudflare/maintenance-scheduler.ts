import { PersistentMaintenanceScheduler } from "../../../server/engine";

export type {
	MaintenanceJobHandler,
	MaintenanceJobHandlers,
	MaintenanceJobKey,
	MaintenanceRunner,
	MaintenanceScheduler
} from "../../../server/engine";

/** Cloudflare wakes the shared durable scheduler through its alarm API. */
export class CoordinatorMaintenanceScheduler extends PersistentMaintenanceScheduler {
	constructor(ctx: DurableObjectState) {
		super(
			ctx.storage.sql,
			{
				getAlarm: () => ctx.storage.getAlarm(),
				setAlarm: (at) => ctx.storage.setAlarm(at),
				deleteAlarm: async () => { await ctx.storage.deleteAlarm(); },
			},
			"[sync-coordinator]",
		);
	}
}
