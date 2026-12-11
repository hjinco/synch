import { CoordinatorClient } from "../../../server/modules/sync";
import { CloudflareVaultRetentionEmailQueue } from "../../runtimes/cloudflare/retention-queue";
import { SHARING_REFRESH_CRON, runSharingRefreshSchedule } from "../../runtimes/cloudflare/sharing-refresh";
import { readPolarProductIdsByPlanId } from "../../../server/modules/billing/managed";
import type { ManagedEnv } from "./config";
import { managedPolicy } from "../../editions/managed";
import { createVaultRetentionFeature } from "../../../server/composition/vault";
import { createDb } from "../../runtimes/cloudflare/app-db";

export const VAULT_RETENTION_CRON = "0 */6 * * *";

export async function runScheduledTasks(
	env: ManagedEnv,
	cron: string,
	now = Date.now(),
): Promise<void> {
	if (cron === SHARING_REFRESH_CRON) {
		const notices = env.RETENTION_NOTIFICATION_QUEUE
			? new CloudflareVaultRetentionEmailQueue(env.RETENTION_NOTIFICATION_QUEUE)
			: undefined;
		await runSharingRefreshSchedule(env, notices);
	} else if (cron === VAULT_RETENTION_CRON) await runVaultRetentionSchedule(env, now);
}

export async function runVaultRetentionSchedule(
	env: ManagedEnv,
	now = Date.now(),
): Promise<void> {
	const db = createDb(env.DB);
	const subscriptions = managedPolicy(db, readPolarProductIdsByPlanId(env));
	const retention = createVaultRetentionFeature({
		db,
		policyReader: subscriptions,
		notices: env.RETENTION_NOTIFICATION_QUEUE && new CloudflareVaultRetentionEmailQueue(env.RETENTION_NOTIFICATION_QUEUE),
		coordinator: new CoordinatorClient(env.SYNC_COORDINATOR),
	});
	await retention.run(now);
}
