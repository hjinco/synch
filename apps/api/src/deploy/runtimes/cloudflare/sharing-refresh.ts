import { CoordinatorClient } from "../../../server/modules/sync";
import { runSharingMaintenance } from "../../../server/composition/sharing";
import { createDb } from "./app-db";
import type { CloudflareRuntimeEnv } from "./config";

export const SHARING_REFRESH_CRON = "*/5 * * * *";

export async function runSharingRefreshSchedule(
	env: CloudflareRuntimeEnv,
): Promise<void> {
	await runSharingMaintenance(createDb(env.DB), new CoordinatorClient(env.SYNC_COORDINATOR));
}
