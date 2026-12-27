import { env } from "cloudflare:workers";
import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it, onTestFinished } from "bun:test";

import { SHARING_REFRESH_CRON } from "../../../src/deploy/runtimes/cloudflare/sharing-refresh";
import { runScheduledTasks } from "../../../src/deploy/targets/cloudflare-managed/scheduled";
import type { SubscriptionPolicyRefreshMessage } from "../../../src/server/modules/subscription";
import { getSubscriptionPlanPolicy } from "../../../src/server/modules/subscription/policy";
import { initializeCoordinatorState, signUpAndCreateVault } from "../../helpers/cloudflare/api";
import { deliverQueueMessage, recordingQueue } from "../../helpers/cloudflare/bindings";
import { addSubscription } from "../../helpers/cloudflare/sharing";
import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import { DrizzleBillingStore } from "../../../src/server/modules/billing/storage/drizzle";

describe("subscription policy refresh integration", () => {
	it("rolls back a subscription when its billing customer belongs to another organization", async () => {
		const first = await signUpAndCreateVault();
		const second = await signUpAndCreateVault();
		const store = new DrizzleBillingStore(createDb(env.DB));
		const input = {
			id: "isolated-sub-1", productId: "test-plus-monthly", organizationId: first.organizationId,
			polarCustomerId: "isolated-customer", polarSubscriptionId: "isolated-polar-sub-1",
			polarCheckoutId: null, status: "active", periodStart: new Date(),
			periodEnd: new Date(Date.now() + 86400000), cancelAtPeriodEnd: false,
		};
		await store.upsertPolarSubscription(input);

		await expect(store.upsertPolarSubscription({
			...input, id: "isolated-sub-2", polarSubscriptionId: "isolated-polar-sub-2", organizationId: second.organizationId,
		})).rejects.toThrow("UNIQUE constraint failed: organization.polar_customer_id");

		expect(await store.readOrganizationSubscriptionStatuses(second.organizationId)).toEqual([]);
		expect(await store.readOrganizationPolarCustomerId(second.organizationId)).toBeNull();
		expect(await store.readOrganizationPolarCustomerId(first.organizationId)).toBe("isolated-customer");
	});

	it("retries missed expirations until the DO has the free storage and history limits", async () => {
		const { organizationId, vaultId } = await signUpAndCreateVault();
		await initializeCoordinatorState(vaultId, getSubscriptionPlanPolicy("plus").limits);
		const periodEnd = Date.now() - 3600000;
		for (const status of ["active", "canceled"]) {
			await addSubscription({ organizationId, status, periodEnd });
		}

		const { run, sendBatch } = expirySchedule();

		await run(periodEnd - 1);
		expect(sendBatch).not.toHaveBeenCalled();
		sendBatch.mockRejectedValueOnce(new Error("queue unavailable"));
		await expect(run(periodEnd)).rejects.toThrow("queue unavailable");
		await run();
		const batch = Array.from(sendBatch.mock.calls[1][0]);
		expect(batch).toEqual([{ body: { type: "subscription_policy_refresh", organizationId } }]);
		await run();
		expect(sendBatch).toHaveBeenCalledTimes(3);

		await deliverQueueMessage(batch[0].body);
		expect(await readVaultPolicyState(vaultId)).toEqual({
			storageLimitBytes: 30_000_000, versionHistoryRetentionDays: 1,
		});
		await run();
		expect(sendBatch).toHaveBeenCalledTimes(3);
	});

	it("queues every due organization once across batch boundaries", async () => {
		onTestFinished(async () => {
			await env.DB.prepare("DELETE FROM organization WHERE id LIKE 'expiry-%'").run();
		});
		await env.DB.prepare(`
			WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < 101)
			INSERT INTO organization (id, name, slug, created_at)
			SELECT 'expiry-' || n, 'Org', 'expiry-' || n, 1 FROM ids
		`).run();
		await env.DB.prepare(`
			INSERT INTO polar_subscription
				(id, organization_id, product_id, polar_customer_id, polar_subscription_id, status, period_end)
			SELECT id, id, 'test-plus-monthly', id, id, 'past_due', 1
			FROM organization WHERE id LIKE 'expiry-%'
		`).run();
		const { run, sendBatch } = expirySchedule();
		await run();
		const batches = sendBatch.mock.calls.map(([batch]) => Array.from(batch));
		expect(batches.map(batch => batch.length)).toEqual([100, 1]);
		expect(new Set(batches.flat().map(({ body }) => body.organizationId)).size).toBe(101);
	});

	it("rechecks the current plan if a subscription renews before the expiration job runs", async () => {
		const { organizationId, vaultId } = await signUpAndCreateVault();
		await initializeCoordinatorState(vaultId, getSubscriptionPlanPolicy("starter").limits);
		const store = new DrizzleBillingStore(createDb(env.DB));
		const sub = {
			id: "renew-sub", productId: "test-plus-monthly", organizationId,
			polarCustomerId: "renew-customer", polarSubscriptionId: "renew-polar-sub",
			polarCheckoutId: null, status: "active", periodStart: new Date(Date.now() - 86400000),
			periodEnd: new Date(Date.now() - 1000), cancelAtPeriodEnd: false,
		};
		await store.upsertPolarSubscription(sub);
		const { run, sendBatch } = expirySchedule();
		await run();
		const batch = Array.from(sendBatch.mock.calls[0][0]);
		expect(batch).toEqual([{ body: { type: "subscription_policy_refresh", organizationId } }]);
		await store.upsertPolarSubscription({ ...sub, periodEnd: new Date(Date.now() + 86400000) });
		await deliverQueueMessage(batch[0].body);
		expect(await readVaultPolicyState(vaultId)).toEqual({
			storageLimitBytes: 5_000_000_000, versionHistoryRetentionDays: 365,
		});
		await run();
		expect(sendBatch).toHaveBeenCalledTimes(1);
	});

	it("applies changed subscription policy limits to active vault durable object state", async () => {
		const productId = "polar-product-starter";
		const { organizationId, vaultId } = await signUpAndCreateVault();
		await initializeCoordinatorState(vaultId, getSubscriptionPlanPolicy("free").limits);
		await addSubscription({ organizationId, productId });
		await deliverQueueMessage(
			{ type: "subscription_policy_refresh", organizationId },
			{ ...env, POLAR_STARTER_MONTHLY_PRODUCT_ID: productId },
		);

		const { storageLimitBytes, versionHistoryRetentionDays } = getSubscriptionPlanPolicy("starter").limits;
		expect(await readVaultPolicyState(vaultId)).toEqual({ storageLimitBytes, versionHistoryRetentionDays });
	});
});

function expirySchedule() {
	const queue = recordingQueue<SubscriptionPolicyRefreshMessage>();
	const run = (now = Date.now()) => runScheduledTasks({
		...env, POLICY_REFRESH_QUEUE: queue,
	}, SHARING_REFRESH_CRON, now);
	return { run, sendBatch: queue.sendBatch };
}

function readVaultPolicyState(vaultId: string) {
	const stub = env.SYNC_COORDINATOR.getByName(vaultId);
	return runInDurableObject(stub, (_, state) => state.storage.sql.exec(`
		SELECT storage_limit_bytes AS storageLimitBytes,
			version_history_retention_days AS versionHistoryRetentionDays
		FROM coordinator_state WHERE id = 1
	`).one());
}
