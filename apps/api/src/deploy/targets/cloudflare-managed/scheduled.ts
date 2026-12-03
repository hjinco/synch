import { SHARING_REFRESH_CRON, runSharingRefreshSchedule } from "../../runtimes/cloudflare/sharing-refresh";
import { CloudflareVaultPurgeQueue } from "../../runtimes/cloudflare/purge-queue";
import { readPolarProductIdsByPlanId } from "../../../server/features/billing/adapters/outbound/product-ids";
import type { ManagedEnv } from "./config";
import { managedPolicy } from "../../editions/managed";
import { createVaultRetentionFeature } from "../../../server/composition/features/create-vault-feature";
import { createDb } from "../../runtimes/cloudflare/app-db";

export const VAULT_RETENTION_CRON = "0 */6 * * *";

export async function runScheduledTasks(
	env: ManagedEnv,
	cron: string,
	now = Date.now(),
): Promise<void> {
	if (cron === SHARING_REFRESH_CRON) await runSharingRefreshSchedule(env);
	else if (cron === VAULT_RETENTION_CRON) await runVaultRetentionSchedule(env, now);
}

export async function runVaultRetentionSchedule(
	env: ManagedEnv,
	now = Date.now(),
): Promise<void> {
	if (!env.VAULT_PURGE_QUEUE) {
		throw new Error("VAULT_PURGE_QUEUE binding is required");
	}

	const db = createDb(env.DB);
	const subscriptions = managedPolicy(db, readPolarProductIdsByPlanId(env));
	const retention = createVaultRetentionFeature({
		db,
		policyReader: subscriptions,
		vaultPurgeQueue: new CloudflareVaultPurgeQueue(env.VAULT_PURGE_QUEUE),
	});
	await retention.run(now);
}
