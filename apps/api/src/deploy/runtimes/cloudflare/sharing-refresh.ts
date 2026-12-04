import { CoordinatorClient } from "../../../server/modules/sync";
import { DrizzleSharingStore, flushSharingRefreshes } from "../../../server/modules/sharing";
import { createDb } from "./app-db";
import type { CloudflareRuntimeEnv } from "./config";

export const SHARING_REFRESH_CRON = "*/5 * * * *";

export async function runSharingRefreshSchedule(
	env: CloudflareRuntimeEnv,
): Promise<void> {
	const sharingStore = new DrizzleSharingStore(createDb(env.DB));
	await flushSharingRefreshes(sharingStore, new CoordinatorClient(env.SYNC_COORDINATOR));
	await sharingStore.pruneExpiredRequests();
}
