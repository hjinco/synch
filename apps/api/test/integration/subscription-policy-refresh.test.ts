import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { SHARING_REFRESH_CRON } from "../../src/deploy/runtimes/cloudflare/sharing-refresh";
import { runScheduledTasks } from "../../src/deploy/targets/cloudflare-managed/scheduled";
import type { SubscriptionPolicyRefreshMessage } from "../../src/server/modules/subscription";
import { createQueueConsumer } from "../../src/deploy/targets/cloudflare-managed/queue";
import { getSubscriptionPlanPolicy } from "../../src/server/modules/subscription/policy";
import { initializeCoordinatorState, signUpAndCreateVault } from "../helpers/api";
import { createDb } from "../../src/deploy/runtimes/cloudflare/app-db";
import { DrizzleBillingStore } from "../../src/server/modules/billing/storage/drizzle";

describe("subscription policy refresh integration", () => {
  it("rolls back a subscription when its billing customer belongs to another organization", async () => {
    const first = await signUpAndCreateVault();
    const second = await signUpAndCreateVault();
    const store = new DrizzleBillingStore(createDb(env.DB));
    const input = {
      id: "isolated-sub-1",
      productId: "test-plus-monthly",
      organizationId: first.organizationId,
      polarCustomerId: "isolated-customer",
      polarSubscriptionId: "isolated-polar-sub-1",
      polarCheckoutId: null,
      status: "active",
      periodStart: new Date(),
      periodEnd: new Date(Date.now() + 86400000),
      cancelAtPeriodEnd: false,
    };
    await store.upsertPolarSubscription(input);

    await expect(
      store.upsertPolarSubscription({
        ...input,
        id: "isolated-sub-2",
        polarSubscriptionId: "isolated-polar-sub-2",
        organizationId: second.organizationId,
      }),
    ).rejects.toThrow("UNIQUE constraint failed: organization.polar_customer_id");

    expect(await store.readOrganizationSubscriptionStatuses(second.organizationId)).toEqual([]);
    expect(await store.readOrganizationPolarCustomerId(second.organizationId)).toBeNull();
    expect(await store.readOrganizationPolarCustomerId(first.organizationId)).toBe(
      "isolated-customer",
    );
  });

  it("retries missed expirations until the DO has the free storage and history limits", async () => {
    const { organizationId, vaultId } = await signUpAndCreateVault();
    await initializeCoordinatorState(vaultId, getSubscriptionPlanPolicy("plus").limits);
    const periodEnd = Date.now() - 3600000;
    for (const status of ["active", "canceled"]) {
      await upsertSubscription({
        organizationId,
        productId: "test-plus-monthly",
        status,
        periodEnd,
      });
    }

    const { run, sendBatch } = expirySchedule();

    await run(periodEnd - 1);
    expect(sendBatch).not.toHaveBeenCalled();
    sendBatch.mockRejectedValueOnce(new Error("queue unavailable"));
    await expect(run(periodEnd)).rejects.toThrow("queue unavailable");
    await run();
    const batch = sendBatch.mock.calls[1]![0];
    expect(batch).toEqual([{ body: { type: "subscription_policy_refresh", organizationId } }]);
    await run();
    expect(sendBatch).toHaveBeenCalledTimes(3);

    await consumeRefresh(batch[0]!.body);
    expect(await readVaultPolicyState(vaultId)).toEqual({
      storageLimitBytes: 30_000_000,
      versionHistoryRetentionDays: 1,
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
    const batches = sendBatch.mock.calls.map(([batch]) => batch);
    expect(batches.map((batch) => batch.length)).toEqual([100, 1]);
    expect(new Set(batches.flat().map(({ body }) => body.organizationId)).size).toBe(101);
  });

  it("rechecks the current plan if a subscription renews before the expiration job runs", async () => {
    const { organizationId, vaultId } = await signUpAndCreateVault();
    await initializeCoordinatorState(vaultId, getSubscriptionPlanPolicy("starter").limits);
    const store = new DrizzleBillingStore(createDb(env.DB));
    const sub = {
      id: "renew-sub",
      productId: "test-plus-monthly",
      organizationId,
      polarCustomerId: "renew-customer",
      polarSubscriptionId: "renew-polar-sub",
      polarCheckoutId: null,
      status: "active",
      periodStart: new Date(Date.now() - 86400000),
      periodEnd: new Date(Date.now() - 1000),
      cancelAtPeriodEnd: false,
    };
    await store.upsertPolarSubscription(sub);
    const { run, sendBatch } = expirySchedule();
    await run();
    const batch = sendBatch.mock.calls[0]![0];
    expect(batch).toEqual([{ body: { type: "subscription_policy_refresh", organizationId } }]);
    await store.upsertPolarSubscription({ ...sub, periodEnd: new Date(Date.now() + 86400000) });
    await consumeRefresh(batch[0]!.body);
    expect(await readVaultPolicyState(vaultId)).toEqual({
      storageLimitBytes: 5_000_000_000,
      versionHistoryRetentionDays: 365,
    });
    await run();
    expect(sendBatch).toHaveBeenCalledOnce();
  });

  it("applies changed subscription policy limits to active vault durable object state", async () => {
    const starterProductId = "polar-product-starter";
    const primary = await signUpAndCreateVault("Policy refresh vault");
    const freePolicy = getSubscriptionPlanPolicy("free");
    const starterPolicy = getSubscriptionPlanPolicy("starter");

    await initializeCoordinatorState(primary.vaultId, freePolicy.limits);
    await upsertSubscription({
      organizationId: primary.organizationId,
      productId: starterProductId,
      status: "active",
      periodEnd: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });

    const message = {
      body: {
        type: "subscription_policy_refresh",
        organizationId: primary.organizationId,
      },
      ack: vi.fn(),
      retry: vi.fn(),
    };

    await createQueueConsumer({
      ...env,
      POLAR_STARTER_MONTHLY_PRODUCT_ID: starterProductId,
    }).handleBatch({
      messages: [message],
    } as never);

    await expect(readVaultPolicyState(primary.vaultId)).resolves.toEqual({
      storageLimitBytes: starterPolicy.limits.storageLimitBytes,
      versionHistoryRetentionDays: starterPolicy.limits.versionHistoryRetentionDays,
    });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });
});

function expirySchedule() {
  const sendBatch = vi.fn(async (_batch: { body: SubscriptionPolicyRefreshMessage }[]) => {});
  const queue = { sendBatch } as unknown as Queue<SubscriptionPolicyRefreshMessage>;
  const run = (now = Date.now()) =>
    runScheduledTasks(
      {
        ...env,
        POLICY_REFRESH_QUEUE: queue,
      },
      SHARING_REFRESH_CRON,
      now,
    );
  return { run, sendBatch };
}

async function consumeRefresh(body: SubscriptionPolicyRefreshMessage) {
  const message = { body, ack: vi.fn(), retry: vi.fn() };
  await createQueueConsumer(env).handleBatch({ messages: [message] } as never);
  expect(message.ack).toHaveBeenCalledOnce();
  expect(message.retry).not.toHaveBeenCalled();
}

async function readVaultPolicyState(vaultId: string): Promise<{
  storageLimitBytes: number;
  versionHistoryRetentionDays: number;
}> {
  const stub = env.SYNC_COORDINATOR.getByName(vaultId);
  return await runInDurableObject(stub, async (_instance, state) => {
    const row = state.storage.sql
      .exec<{
        storage_limit_bytes: number;
        version_history_retention_days: number;
      }>(
        `
				SELECT
					storage_limit_bytes,
					version_history_retention_days
				FROM coordinator_state
				WHERE id = 1
				`,
      )
      .toArray()[0];

    if (!row) {
      throw new Error("coordinator_state row was not initialized");
    }

    return {
      storageLimitBytes: Number(row.storage_limit_bytes),
      versionHistoryRetentionDays: Number(row.version_history_retention_days),
    };
  });
}

async function upsertSubscription(input: {
  organizationId: string;
  productId: string;
  status: string;
  periodEnd: number;
}): Promise<void> {
  const subscriptionId = `sub-${crypto.randomUUID()}`;
  await env.DB.prepare(
    [
      "INSERT INTO polar_subscription (",
      "id, product_id, organization_id, polar_customer_id,",
      "polar_subscription_id, polar_checkout_id, status,",
      "period_start, period_end, cancel_at_period_end",
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ].join(" "),
  )
    .bind(
      `polar-${subscriptionId}`,
      input.productId,
      input.organizationId,
      "customer-policy-refresh",
      subscriptionId,
      "checkout-policy-refresh",
      input.status,
      Date.now(),
      input.periodEnd,
      0,
    )
    .run();
}
