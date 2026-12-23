import { DrizzleSubscriptionExpiryStore } from "../../../server/modules/subscription";
import { CoordinatorClient } from "../../../server/modules/sync";
import { CloudflareVaultRetentionEmailQueue } from "../../runtimes/cloudflare/retention-queue";
import {
  SHARING_REFRESH_CRON,
  runSharingRefreshSchedule,
} from "../../runtimes/cloudflare/sharing-refresh";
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
    const results = await Promise.allSettled([
      runSharingRefreshSchedule(env, notices),
      enqueueExpiredSubscriptions(env, now),
    ]);
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
    }
  } else if (cron === VAULT_RETENTION_CRON) await runVaultRetentionSchedule(env, now);
}

async function enqueueExpiredSubscriptions(env: ManagedEnv, now: number) {
  const queue = env.POLICY_REFRESH_QUEUE;
  if (!queue) throw new Error("POLICY_REFRESH_QUEUE binding is required");
  const expiries = new DrizzleSubscriptionExpiryStore(createDb(env.DB));
  const batchSize = 100;
  let after: string | undefined;
  for (;;) {
    const ids = await expiries.listDueOrganizations(new Date(now), after, batchSize);
    if (!ids.length) return;
    await queue.sendBatch(
      ids.map((organizationId) => ({
        body: { type: "subscription_policy_refresh", organizationId },
      })),
    );
    if (ids.length < batchSize) return;
    after = ids.at(-1);
  }
}

export async function runVaultRetentionSchedule(env: ManagedEnv, now = Date.now()): Promise<void> {
  const db = createDb(env.DB);
  const subscriptions = managedPolicy(db, readPolarProductIdsByPlanId(env));
  const retention = createVaultRetentionFeature({
    db,
    policyReader: subscriptions,
    notices:
      env.RETENTION_NOTIFICATION_QUEUE &&
      new CloudflareVaultRetentionEmailQueue(env.RETENTION_NOTIFICATION_QUEUE),
    coordinator: new CoordinatorClient(env.SYNC_COORDINATOR),
  });
  await retention.run(now);
}
