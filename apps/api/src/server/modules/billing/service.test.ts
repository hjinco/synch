import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BillingProvider } from "./provider";
import type { BillingAccountStore, BillingSubscriptionStore } from "./storage/contracts";
import type { BillingApplicationConfig } from "./types";
import { createBillingOperations } from "./service";
import type {
  SubscriptionBillingInterval,
  SubscriptionPlanId,
  SubscriptionProductIdsByPlanId,
} from "../subscription";

const polarMocks = {
  createPolarCheckout: vi.fn<BillingProvider["createCheckout"]>(),
  createPolarCustomerPortalSession: vi.fn<BillingProvider["createCustomerPortalSession"]>(),
  updatePolarSubscriptionProduct: vi.fn<BillingProvider["updateSubscriptionProduct"]>(),
};

describe("createBillingOperations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-08T00:00:00.000Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("creates starter checkout for the user's default organization", async () => {
    polarMocks.createPolarCheckout.mockResolvedValueOnce({
      checkoutId: "checkout-1",
      url: "https://polar.example/checkout-1",
    });
    const repository = fakeBillingRepository({
      defaultOrganizationId: "org-1",
      subscriptions: [],
    });
    const service = createBillingService(repository);

    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "starter",
      }),
    ).resolves.toEqual({
      checkoutId: "checkout-1",
      url: "https://polar.example/checkout-1",
    });
    expect(repository.readDefaultOrganizationIdForUser).toHaveBeenCalledWith("user-1");
    expect(polarMocks.createPolarCheckout).toHaveBeenCalledWith({
      planId: "starter",
      billingInterval: "monthly",
      productId: "starter-monthly-product",
      organizationId: "org-1",
      polarCustomerId: null,
      userId: "user-1",
      email: "user@example.com",
    });
  });

  it("uses the selected organization's existing customer when another admin renews", async () => {
    polarMocks.createPolarCheckout.mockResolvedValueOnce({
      checkoutId: "checkout-2",
      url: "https://polar.example/checkout-2",
    });
    const repository = fakeBillingRepository({
      defaultOrganizationId: "org-1",
      polarCustomerId: "legacy-org-2-customer",
      subscriptions: [],
    });
    const service = createBillingService(repository);

    await service.createCheckout({
      userId: "new-admin",
      organizationId: "org-2",
      email: "new-admin@example.com",
      planId: "starter",
    });

    expect(repository.readDefaultOrganizationIdForUser).not.toHaveBeenCalled();
    expect(repository.readOrganizationPolarCustomerId).toHaveBeenCalledWith("org-2");
    expect(polarMocks.createPolarCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: "org-2",
        polarCustomerId: "legacy-org-2-customer",
      }),
    );
  });

  it("creates annual starter checkout for the user's default organization", async () => {
    polarMocks.createPolarCheckout.mockResolvedValueOnce({
      checkoutId: "checkout-annual",
      url: "https://polar.example/checkout-annual",
    });
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [],
      }),
    );

    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "starter",
        billingInterval: "annual",
      }),
    ).resolves.toEqual({
      checkoutId: "checkout-annual",
      url: "https://polar.example/checkout-annual",
    });
    expect(polarMocks.createPolarCheckout).toHaveBeenCalledWith(
      expect.objectContaining({
        planId: "starter",
        billingInterval: "annual",
        productId: "starter-annual-product",
      }),
    );
  });

  it("rejects starter checkout when the user has no organization", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: null,
        subscriptions: [],
      }),
    );

    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "starter",
      }),
    ).rejects.toMatchObject({
      code: "organization_required",
    });
    expect(polarMocks.createPolarCheckout).not.toHaveBeenCalled();
  });

  it("rejects starter checkout when the organization already has starter access", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [
          {
            productId: "starter-monthly-product",
            polarSubscriptionId: "sub-1",
            status: "active",
            periodEnd: new Date(Date.now() + 60_000),
            cancelAtPeriodEnd: false,
            updatedAt: new Date(),
          },
        ],
      }),
    );

    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "starter",
      }),
    ).rejects.toMatchObject({
      code: "subscription_already_active",
    });
    expect(polarMocks.createPolarCheckout).not.toHaveBeenCalled();
  });

  it("rejects checkout when the organization already has another paid plan access", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [
          {
            productId: "plus-product",
            polarSubscriptionId: "sub-1",
            status: "active",
            periodEnd: new Date(Date.now() + 60_000),
            cancelAtPeriodEnd: false,
            updatedAt: new Date(),
          },
        ],
      }),
      {
        starter: {
          monthly: "starter-monthly-product",
        },
        plus: {
          monthly: "plus-product",
        },
      },
    );

    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "starter",
      }),
    ).rejects.toMatchObject({
      code: "subscription_already_active",
    });
    expect(polarMocks.createPolarCheckout).not.toHaveBeenCalled();
  });

  it("rejects checkout when the plan product id is not configured", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [],
      }),
      {},
    );

    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "starter",
      }),
    ).rejects.toThrow();
    expect(polarMocks.createPolarCheckout).not.toHaveBeenCalled();
  });

  it("rejects checkout for plans that are not checkout enabled", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [],
      }),
    );

    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "free",
      }),
    ).rejects.toMatchObject({
      code: "plan_not_available",
    });
    await expect(
      service.createCheckout({
        userId: "user-1",
        email: "user@example.com",
        planId: "self_hosted",
      }),
    ).rejects.toMatchObject({
      code: "plan_not_available",
    });
    expect(polarMocks.createPolarCheckout).not.toHaveBeenCalled();
  });

  it("preserves a null period end when a more recently updated subscription has expired", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [
          {
            productId: "starter-monthly-product",
            polarSubscriptionId: "expired",
            status: "canceled",
            periodEnd: new Date("2026-05-07T00:00:00Z"),
            cancelAtPeriodEnd: true,
            updatedAt: new Date(),
          },
          {
            productId: "starter-annual-product",
            polarSubscriptionId: "current",
            status: "active",
            periodEnd: null,
            cancelAtPeriodEnd: false,
            updatedAt: new Date("2026-05-06T00:00:00Z"),
          },
        ],
      }),
    );

    await expect(service.readBillingStatus("user-1")).resolves.toMatchObject({
      active: true,
      billingInterval: "annual",
      status: "active",
      cancelAtPeriodEnd: false,
      periodEnd: null,
    });
  });

  it("reports starter billing status for a matching active product subscription", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [
          {
            productId: "starter-monthly-product",
            polarSubscriptionId: "sub-1",
            status: "active",
            periodEnd: new Date("2026-05-09T00:00:00.000Z"),
            cancelAtPeriodEnd: false,
            updatedAt: new Date(),
          },
        ],
      }),
    );

    await expect(service.readBillingStatus("user-1")).resolves.toEqual({
      planId: "starter",
      billingInterval: "monthly",
      active: true,
      status: "active",
      cancelAtPeriodEnd: false,
      periodEnd: "2026-05-09T00:00:00.000Z",
      canManageBilling: true,
    });
  });

  it("reports starter annual billing status for a matching annual product subscription", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [
          {
            productId: "starter-annual-product",
            polarSubscriptionId: "sub-1",
            status: "active",
            periodEnd: new Date("2026-05-09T00:00:00.000Z"),
            cancelAtPeriodEnd: true,
            updatedAt: new Date(),
          },
        ],
      }),
    );

    await expect(service.readBillingStatus("user-1")).resolves.toEqual({
      planId: "starter",
      billingInterval: "annual",
      active: true,
      status: "active",
      cancelAtPeriodEnd: true,
      periodEnd: "2026-05-09T00:00:00.000Z",
      canManageBilling: true,
    });
  });

  it("reports that organization members cannot manage billing", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        organizationRole: "member",
        subscriptions: [
          {
            productId: "starter-monthly-product",
            polarSubscriptionId: "sub-1",
            status: "active",
            periodEnd: new Date("2026-05-09T00:00:00.000Z"),
            cancelAtPeriodEnd: false,
            updatedAt: new Date(),
          },
        ],
      }),
    );

    await expect(service.readBillingStatus("user-1")).resolves.toMatchObject({
      planId: "starter",
      canManageBilling: false,
    });
  });

  it("falls back to free billing status for unknown products", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        subscriptions: [
          {
            productId: "other-product",
            polarSubscriptionId: "sub-1",
            status: "active",
            periodEnd: new Date("2026-05-09T00:00:00.000Z"),
            cancelAtPeriodEnd: false,
            updatedAt: new Date(),
          },
        ],
      }),
    );

    await expect(service.readBillingStatus("user-1")).resolves.toEqual({
      planId: "free",
      billingInterval: null,
      active: false,
      status: "active",
      cancelAtPeriodEnd: false,
      periodEnd: "2026-05-09T00:00:00.000Z",
      canManageBilling: true,
    });
  });

  it("selects and switches an active monthly subscription to the annual product", async () => {
    const monthlySubscription = {
      productId: "starter-monthly-product",
      polarSubscriptionId: "sub-1",
      status: "active",
      periodEnd: new Date("2026-06-01T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
      updatedAt: new Date(),
    };
    const canceledSubscription = {
      ...monthlySubscription,
      polarSubscriptionId: "sub-old",
      status: "canceled",
      cancelAtPeriodEnd: true,
    };
    const annualSubscription = {
      ...monthlySubscription,
      productId: "starter-annual-product",
      periodEnd: new Date("2027-05-08T00:00:00.000Z"),
    };
    const repository = fakeBillingRepository({
      defaultOrganizationId: "org-1",
      subscriptions: [monthlySubscription],
    });
    vi.mocked(repository.readOrganizationSubscriptionStatuses)
      .mockResolvedValueOnce([canceledSubscription, monthlySubscription])
      .mockResolvedValueOnce([annualSubscription]);
    const upsertInput = {
      id: "polar-sub-sub-1",
      productId: "starter-annual-product",
      organizationId: "org-1",
      polarCustomerId: "customer-1",
      polarSubscriptionId: "sub-1",
      polarCheckoutId: null,
      status: "active",
      periodStart: new Date("2026-05-08T00:00:00.000Z"),
      periodEnd: new Date("2027-05-08T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
    };
    polarMocks.updatePolarSubscriptionProduct.mockResolvedValueOnce(upsertInput);
    const onSubscriptionUpsert = vi.fn(async () => {});
    const service = createBillingService(repository, undefined, {
      onSubscriptionUpsert,
    });

    await expect(
      service.changeSubscriptionPlan({
        userId: "user-1",
        planId: "starter",
        billingInterval: "annual",
      }),
    ).resolves.toEqual({
      planId: "starter",
      billingInterval: "annual",
      active: true,
      status: "active",
      cancelAtPeriodEnd: false,
      periodEnd: "2027-05-08T00:00:00.000Z",
      canManageBilling: true,
    });
    expect(polarMocks.updatePolarSubscriptionProduct).toHaveBeenCalledWith({
      organizationId: "org-1",
      polarSubscriptionId: "sub-1",
      productId: "starter-annual-product",
    });
    expect(repository.upsertPolarSubscription).toHaveBeenCalledWith(upsertInput);
    expect(onSubscriptionUpsert).toHaveBeenCalledWith("org-1");
  });

  it("returns the changed status when policy refresh notification fails", async () => {
    const monthlySubscription = {
      productId: "starter-monthly-product",
      polarSubscriptionId: "sub-1",
      status: "active",
      periodEnd: new Date("2026-06-01T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
      updatedAt: new Date(),
    };
    const annualSubscription = {
      ...monthlySubscription,
      productId: "starter-annual-product",
      periodEnd: new Date("2027-05-08T00:00:00.000Z"),
    };
    const repository = fakeBillingRepository({
      defaultOrganizationId: "org-1",
      subscriptions: [monthlySubscription],
    });
    vi.mocked(repository.readOrganizationSubscriptionStatuses)
      .mockResolvedValueOnce([monthlySubscription])
      .mockResolvedValueOnce([annualSubscription]);
    polarMocks.updatePolarSubscriptionProduct.mockResolvedValueOnce({
      id: "polar-sub-sub-1",
      productId: "starter-annual-product",
      organizationId: "org-1",
      polarCustomerId: "customer-1",
      polarSubscriptionId: "sub-1",
      polarCheckoutId: null,
      status: "active",
      periodStart: new Date("2026-05-08T00:00:00.000Z"),
      periodEnd: new Date("2027-05-08T00:00:00.000Z"),
      cancelAtPeriodEnd: false,
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const service = createBillingService(repository, undefined, {
      onSubscriptionUpsert: vi.fn(async () => {
        throw new Error("queue unavailable");
      }),
    });

    await expect(
      service.changeSubscriptionPlan({
        userId: "user-1",
        planId: "starter",
        billingInterval: "annual",
      }),
    ).resolves.toMatchObject({
      planId: "starter",
      billingInterval: "annual",
      active: true,
    });
    expect(repository.upsertPolarSubscription).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        source: "billing subscription policy refresh",
      }),
    );
  });

  const monthlySubscription = {
    productId: "starter-monthly-product",
    polarSubscriptionId: "sub-1",
    status: "active",
    periodEnd: new Date("2026-06-01T00:00:00.000Z"),
    cancelAtPeriodEnd: false,
    updatedAt: new Date("2026-05-08T00:00:00.000Z"),
  };

  it("does not announce a plan change for a deleted organization", async () => {
    const repository = fakeBillingRepository({
      defaultOrganizationId: "org-1",
      subscriptions: [monthlySubscription],
    });
    const onSubscriptionUpsert = vi.fn();
    vi.mocked(repository.upsertPolarSubscription).mockResolvedValueOnce(false);
    polarMocks.updatePolarSubscriptionProduct.mockResolvedValueOnce({
      ...monthlySubscription,
      id: "sub",
      productId: "starter-annual-product",
      organizationId: "org-1",
      polarCustomerId: "customer",
      polarCheckoutId: null,
      periodStart: new Date(),
    });

    const service = createBillingService(repository, undefined, { onSubscriptionUpsert });
    await expect(
      service.changeSubscriptionPlan({
        userId: "user-1",
        planId: "starter",
        billingInterval: "annual",
      }),
    ).rejects.toMatchObject({ code: "billing_permission_required" });
    expect(onSubscriptionUpsert).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    account: Parameters<typeof fakeBillingRepository>[0];
    planId: SubscriptionPlanId;
    billingInterval: SubscriptionBillingInterval;
    code: string;
  }>([
    {
      name: "rejects plan changes when there is no active subscription",
      account: { defaultOrganizationId: "org-1", subscriptions: [] },
      planId: "starter",
      billingInterval: "annual",
      code: "subscription_not_active",
    },
    {
      name: "rejects plan changes when the subscription only has period access",
      account: {
        defaultOrganizationId: "org-1",
        subscriptions: [{ ...monthlySubscription, status: "canceled", cancelAtPeriodEnd: true }],
      },
      planId: "starter",
      billingInterval: "annual",
      code: "subscription_not_active",
    },
    {
      name: "rejects plan changes to the product already in use",
      account: { defaultOrganizationId: "org-1", subscriptions: [monthlySubscription] },
      planId: "starter",
      billingInterval: "monthly",
      code: "subscription_plan_unchanged",
    },
    {
      name: "rejects switching from annual to monthly billing",
      account: {
        defaultOrganizationId: "org-1",
        subscriptions: [
          {
            ...monthlySubscription,
            productId: "starter-annual-product",
            periodEnd: new Date("2027-05-08T00:00:00.000Z"),
          },
        ],
      },
      planId: "starter",
      billingInterval: "monthly",
      code: "billing_interval_downgrade_not_allowed",
    },
    {
      name: "rejects plan changes for plans that are not checkout enabled",
      account: { defaultOrganizationId: "org-1", subscriptions: [] },
      planId: "free",
      billingInterval: "annual",
      code: "plan_not_available",
    },
    {
      name: "rejects plan changes when the user has no organization",
      account: { defaultOrganizationId: null, subscriptions: [] },
      planId: "starter",
      billingInterval: "annual",
      code: "organization_required",
    },
    {
      name: "rejects plan changes from organization members without billing permission",
      account: {
        defaultOrganizationId: "org-1",
        organizationRole: "member",
        subscriptions: [monthlySubscription],
      },
      planId: "starter",
      billingInterval: "annual",
      code: "billing_permission_required",
    },
  ])("$name", async ({ account, planId, billingInterval, code }) => {
    const service = createBillingService(fakeBillingRepository(account));
    await expect(
      service.changeSubscriptionPlan({ userId: "user-1", planId, billingInterval }),
    ).rejects.toMatchObject({ code });
    expect(polarMocks.updatePolarSubscriptionProduct).not.toHaveBeenCalled();
  });

  it("creates a customer portal session for the user's default organization", async () => {
    polarMocks.createPolarCustomerPortalSession.mockResolvedValueOnce({
      url: "https://polar.example/portal",
    });
    const repository = fakeBillingRepository({
      defaultOrganizationId: "org-1",
      polarCustomerId: "customer-1",
      subscriptions: [],
    });
    const service = createBillingService(repository);

    await expect(service.createCustomerPortalSession("user-1", "/ko/billing")).resolves.toEqual({
      url: "https://polar.example/portal",
    });
    expect(repository.readDefaultOrganizationIdForUser).toHaveBeenCalledWith("user-1");
    expect(repository.readOrganizationPolarCustomerId).toHaveBeenCalledWith("org-1");
    expect(polarMocks.createPolarCustomerPortalSession).toHaveBeenCalledWith({
      polarCustomerId: "customer-1",
      returnUrl: "https://synch.example/ko/billing",
    });
  });

  it.each([
    ["/billing", "https://synch.example/billing"],
    ["/ko/billing?tab=invoices", "https://synch.example/ko/billing?tab=invoices"],
    ["/billing?tab=invoices#history", "https://synch.example/billing?tab=invoices#history"],
  ])("resolves valid relative portal return path %s", async (returnPath, expectedReturnUrl) => {
    polarMocks.createPolarCustomerPortalSession.mockResolvedValueOnce({
      url: "https://polar.example/portal",
    });
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        polarCustomerId: "customer-1",
        subscriptions: [],
      }),
    );

    await expect(service.createCustomerPortalSession("user-1", returnPath)).resolves.toEqual({
      url: "https://polar.example/portal",
    });
    expect(polarMocks.createPolarCustomerPortalSession).toHaveBeenCalledWith({
      polarCustomerId: "customer-1",
      returnUrl: expectedReturnUrl,
    });
  });

  it.each([
    "/\\example.invalid/path",
    "/\t/example.invalid/path",
    "/\n/example.invalid/path",
    "/\r/example.invalid/path",
    "//example.invalid/path",
    "https://example.invalid/path",
    "/billing\\nested",
    "",
  ])("rejects invalid or cross-origin portal return path (%j)", async (returnPath) => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        polarCustomerId: "customer-1",
        subscriptions: [],
      }),
    );

    await expect(service.createCustomerPortalSession("user-1", returnPath)).rejects.toMatchObject({
      code: "invalid_billing_portal_return_path",
    });
    expect(polarMocks.createPolarCustomerPortalSession).not.toHaveBeenCalled();
  });

  it("rejects customer portal sessions when the user has no organization", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: null,
        subscriptions: [],
      }),
    );

    await expect(service.createCustomerPortalSession("user-1")).rejects.toMatchObject({
      code: "organization_required",
    });
    expect(polarMocks.createPolarCustomerPortalSession).not.toHaveBeenCalled();
  });

  it("rejects customer portal sessions from organization members without billing permission", async () => {
    const repository = fakeBillingRepository({
      defaultOrganizationId: "org-1",
      organizationRole: "member",
      polarCustomerId: "customer-1",
      subscriptions: [],
    });
    const service = createBillingService(repository);

    await expect(service.createCustomerPortalSession("user-1")).rejects.toMatchObject({
      code: "billing_permission_required",
    });
    expect(repository.readOrganizationPolarCustomerId).not.toHaveBeenCalled();
    expect(polarMocks.createPolarCustomerPortalSession).not.toHaveBeenCalled();
  });

  it("rejects customer portal sessions when the organization has no Polar customer", async () => {
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        polarCustomerId: null,
        subscriptions: [],
      }),
    );

    await expect(service.createCustomerPortalSession("user-1")).rejects.toMatchObject({
      code: "billing_customer_not_found",
    });
    expect(polarMocks.createPolarCustomerPortalSession).not.toHaveBeenCalled();
  });

  it("propagates portal session failures from the Polar client", async () => {
    // Synthetic fixture error: verifies the failure is passed through unwrapped.
    polarMocks.createPolarCustomerPortalSession.mockRejectedValueOnce(
      new Error("simulated polar failure"),
    );
    const service = createBillingService(
      fakeBillingRepository({
        defaultOrganizationId: "org-1",
        polarCustomerId: "customer-1",
        subscriptions: [],
      }),
      undefined,
      { accessToken: undefined },
    );

    await expect(service.createCustomerPortalSession("user-1")).rejects.toThrow(
      "simulated polar failure",
    );
  });
});

function createBillingService(
  repository: BillingAccountStore & BillingSubscriptionStore,
  productIdsByPlanId: SubscriptionProductIdsByPlanId = {
    starter: {
      monthly: "starter-monthly-product",
      annual: "starter-annual-product",
    },
  },
  configOverrides: Partial<BillingApplicationConfig> = {},
): ReturnType<typeof createBillingOperations> {
  return createBillingOperations({
    accountStore: repository,
    subscriptionStore: repository,
    provider: {
      createCheckout: polarMocks.createPolarCheckout,
      updateSubscriptionProduct: polarMocks.updatePolarSubscriptionProduct,
      createCustomerPortalSession: polarMocks.createPolarCustomerPortalSession,
    },
    config: {
      productIdsByPlanId,
      publicBaseUrl: "https://api.synch.example",
      wwwBaseUrl: "https://synch.example",
      ...configOverrides,
    },
  });
}

function fakeBillingRepository(input: {
  defaultOrganizationId: string | null;
  organizationRole?: string | null;
  polarCustomerId?: string | null;
  subscriptions: Awaited<
    ReturnType<BillingSubscriptionStore["readOrganizationSubscriptionStatuses"]>
  >;
}): BillingAccountStore & BillingSubscriptionStore {
  return {
    readDefaultOrganizationIdForUser: vi.fn(async () => input.defaultOrganizationId),
    readOrganizationRoleForUser: vi.fn(
      async () => input.organizationRole ?? (input.defaultOrganizationId ? "owner" : null),
    ),
    readOrganizationPolarCustomerId: vi.fn(async () => input.polarCustomerId ?? null),
    readOrganizationSubscriptionStatuses: vi.fn(async () => input.subscriptions),
    upsertPolarSubscription: vi.fn(async () => true),
  };
}
