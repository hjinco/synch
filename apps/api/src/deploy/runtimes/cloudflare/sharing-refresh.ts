import { DrizzleSharingStore } from "../../../server/features/sharing/adapters/drizzle-sharing-store";
import { CoordinatorProxyRepository } from "../../../server/features/sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import { createDb } from "./app-db";
import { flushSharingRefreshes } from "../../../server/features/sharing/application/refresh";
import type { CloudflareRuntimeEnv } from "./config";

export const SHARING_REFRESH_CRON = "*/5 * * * *";

export async function runSharingRefreshSchedule(
	env: CloudflareRuntimeEnv,
): Promise<void> {
	const sharingStore = new DrizzleSharingStore(createDb(env.DB));
	await flushSharingRefreshes(sharingStore, new CoordinatorProxyRepository(env.SYNC_COORDINATOR));
	await sharingStore.pruneExpiredRequests();
}
