import { describe, expect, it, vi } from "vitest";

import { SubscriptionPolicyRefreshConsumer } from "./consumer";
import { getSubscriptionPlanPolicy } from "./policy";
import { createPolicyRefresh } from "./refresh";
import type { SubscriptionPolicyDataReader } from "./storage";
import { SubscriptionService } from "./service";

describe("SubscriptionService", () => {
  describe("readOrganizationPolicy", () => {
    it("uses the hosted free policy when no persistence reader is configured", async () => {
      await expect(new SubscriptionService().readOrganizationPolicy("org-1")).resolves.toEqual(
        getSubscriptionPlanPolicy("free"),
      );
    });

    it("uses the starter policy for a matching active product subscription", async () => {
      const service = new SubscriptionService({
        dataReader: policyDataReader({
          subscriptions: [
            {
              productId: "starter-annual-product",
              status: "active",
              periodEnd: null,
            },
          ],
        }),
        productIdsByPlanId: {
          starter: {
            monthly: "starter-monthly-product",
            annual: "starter-annual-product",
          },
        },
      });

      await expect(service.readOrganizationPolicy("org-1")).resolves.toMatchObject({
        id: "starter",
      });
    });

    it("ignores active subscriptions for unknown products", async () => {
      const service = new SubscriptionService({
        dataReader: policyDataReader({
          subscriptions: [
            {
              productId: "other-product",
              status: "active",
              periodEnd: null,
            },
          ],
        }),
        productIdsByPlanId: {
          starter: {
            monthly: "starter-monthly-product",
            annual: "starter-annual-product",
          },
        },
      });

      await expect(service.readOrganizationPolicy("org-1")).resolves.toMatchObject({
        id: "free",
      });
    });

    it("applies organization synced vault overrides on top of the plan policy", async () => {
      const service = new SubscriptionService({
        dataReader: policyDataReader({
          organization: { syncedVaults: 3 },
        }),
      });

      const basePolicy = getSubscriptionPlanPolicy("free");
      await expect(service.readOrganizationPolicy("org-1")).resolves.toEqual({
        ...basePolicy,
        limits: { ...basePolicy.limits, syncedVaults: 3 },
      });
    });
  });

  describe("refreshOrganizationPolicy", () => {
    it("applies the current limits to every active vault", async () => {
      const vaultReader = {
        listActiveVaultIdsForOrganization: vi.fn(async () => ["vault-1", "vault-2"]),
      };
      const vaultPolicyWriter = {
        applyVaultPolicy: vi.fn(async () => {}),
      };
      const service = new SubscriptionService({
        dataReader: policyDataReader({
          subscriptions: [
            {
              productId: "starter-annual-product",
              status: "active",
              periodEnd: null,
            },
          ],
        }),
        productIdsByPlanId: {
          starter: {
            monthly: "starter-monthly-product",
            annual: "starter-annual-product",
          },
        },
      });
      const expiries = { markExpiriesRefreshed: vi.fn() };
      const refresh = createPolicyRefresh(service, vaultReader, vaultPolicyWriter, expiries);

      await refresh.refreshOrganizationPolicy("org-1");

      expect(expiries.markExpiriesRefreshed).toHaveBeenCalledWith("org-1", expect.any(Date));
      expect(vaultReader.listActiveVaultIdsForOrganization).toHaveBeenCalledWith("org-1");
      expect(vaultPolicyWriter.applyVaultPolicy).toHaveBeenCalledTimes(2);
      expect(vaultPolicyWriter.applyVaultPolicy).toHaveBeenCalledWith(
        "vault-1",
        getSubscriptionPlanPolicy("starter").limits,
      );
    });

    it.each([
      ["plus", "free"],
      ["free", "plus"],
    ] as const)("retries a stale write that finished after a %s to %s change", async (from, to) => {
      let current = getSubscriptionPlanPolicy(from);
      const next = getSubscriptionPlanPolicy(to);
      const expiries = { markExpiriesRefreshed: vi.fn() };
      const writer = { applyVaultPolicy: vi.fn(async () => {}) };
      const refresh = createPolicyRefresh(
        { readOrganizationPolicy: async () => current },
        { listActiveVaultIdsForOrganization: async () => ["vault-1"] },
        writer,
        expiries,
      );
      writer.applyVaultPolicy.mockImplementationOnce(async () => {
        current = next;
        await refresh.refreshOrganizationPolicy("org-1");
      });
      const consumer = new SubscriptionPolicyRefreshConsumer(refresh);
      const message = {
        body: { type: "subscription_policy_refresh" as const, organizationId: "org-1" },
        ack: vi.fn(),
        retry: vi.fn(),
      };

      await consumer.handleMessage(message);
      expect(message.retry).toHaveBeenCalledOnce();
      expect(message.ack).not.toHaveBeenCalled();
      expect(expiries.markExpiriesRefreshed).toHaveBeenCalledOnce();

      await consumer.handleMessage(message);
      expect(writer.applyVaultPolicy).toHaveBeenLastCalledWith("vault-1", next.limits);
      expect(message.ack).toHaveBeenCalledOnce();
    });

    it("rejects when a vault policy cannot be applied", async () => {
      const vaultPolicyWriter = {
        applyVaultPolicy: vi.fn(async () => {
          throw new Error("vault policy refresh failed");
        }),
      };
      const expiries = { markExpiriesRefreshed: vi.fn() };
      const refresh = createPolicyRefresh(
        new SubscriptionService(),
        { listActiveVaultIdsForOrganization: async () => ["vault-1", "vault-2"] },
        vaultPolicyWriter,
        expiries,
      );
      await expect(refresh.refreshOrganizationPolicy("org-1")).rejects.toThrow(
        "failed to refresh policy for 2 vault",
      );
      expect(expiries.markExpiriesRefreshed).not.toHaveBeenCalled();
      expect(vaultPolicyWriter.applyVaultPolicy).toHaveBeenCalledTimes(2);
    });
  });
});

function policyDataReader(
  data: Partial<Awaited<ReturnType<SubscriptionPolicyDataReader["readOrganizationPolicyData"]>>>,
): SubscriptionPolicyDataReader {
  return {
    readOrganizationPolicyData: async () => ({
      subscriptions: [],
      organization: null,
      ...data,
    }),
  };
}
