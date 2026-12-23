import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SessionReader } from "../auth";
import type { BillingService } from "./service";
import { apiError, onError } from "../../http/errors";
import { createRequireTrustedWriteOrigin } from "../../platform/http/trusted-write-origin";
import { mapBillingApplicationError } from "./error-mapper";
import { BillingApplicationError } from "./errors";
import { registerBillingRoutes } from "./routes";

const authMocks = { readSession: vi.fn<SessionReader["readSession"]>() };
const signedIn = {
  user: { id: "user-1", email: "user@example.com", name: "User" },
  session: { id: "session", expiresAt: Date.now() + 60000, activeOrganizationId: null },
};

const trustedOrigin = "https://app.example";

describe("billing routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("uses the session identity and selected organization for checkout", async () => {
    authMocks.readSession.mockResolvedValueOnce(signedIn);
    const checkout = { checkoutId: "checkout-1", url: "https://polar.example/checkout" };
    const billingService = fakeBillingService({ createCheckout: vi.fn(async () => checkout) });
    const response = await createTestApp(billingService).request("/v1/billing/checkout", {
      method: "POST",
      headers: { origin: trustedOrigin, "content-type": "application/json" },
      body: JSON.stringify({ organizationId: "org-2" }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(checkout);
    expect(billingService.createCheckout).toHaveBeenCalledWith({
      userId: signedIn.user.id,
      email: signedIn.user.email,
      organizationId: "org-2",
      planId: "starter",
      billingInterval: "monthly",
    });
  });

  it.each([
    ["checkout", { organizationId: "" }],
    ["checkout", { planId: "unknown" }],
    ["checkout", { unexpected: true }],
    ["change", { planId: "starter", billingInterval: 12 }],
    ["portal", { returnPath: 42 }],
    ["portal", { returnPath: "" }],
    ["portal", { returnPath: "billing" }],
    ["portal", { returnPath: "https://external.example/billing" }],
    ["portal", { returnPath: "//external.example/billing" }],
    ["portal", { returnPath: "/\\example.invalid/path" }],
    ["portal", { returnPath: "/\t/example.invalid/path" }],
    ["portal", { returnPath: "/\n/example.invalid/path" }],
    ["portal", { returnPath: "/\r/example.invalid/path" }],
    ["portal", { returnPath: "/billing\\nested" }],
    ["portal", { returnPath: "/\u0000/billing" }],
    ["portal", { returnPath: "/\u007f/billing" }],
  ] as const)("rejects invalid %s input before billing calls (%j)", async (action, body) => {
    authMocks.readSession.mockResolvedValueOnce(signedIn);
    const billingService = fakeBillingService();
    const response = await createTestApp(billingService).request(`/v1/billing/${action}`, {
      method: "POST",
      headers: { origin: trustedOrigin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "bad_request" });
    expect(billingService.createCheckout).not.toHaveBeenCalled();
    expect(billingService.changeSubscriptionPlan).not.toHaveBeenCalled();
    expect(billingService.createCustomerPortalSession).not.toHaveBeenCalled();
  });

  it("explains why checkout needs a different billing email", async () => {
    authMocks.readSession.mockResolvedValueOnce(signedIn);
    const app = createTestApp(
      fakeBillingService({
        createCheckout: vi.fn(async () => {
          throw new BillingApplicationError("billing_email_unavailable");
        }),
      }),
    );

    const response = await app.request("/v1/billing/checkout", {
      method: "POST",
      headers: { origin: trustedOrigin },
    });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: "billing_email_unavailable",
      message: expect.stringContaining("different email"),
    });
  });

  it("requires authentication for customer portal sessions", async () => {
    authMocks.readSession.mockResolvedValueOnce(null);
    const app = createTestApp();

    const response = await app.request("/v1/billing/portal", {
      method: "POST",
      headers: { origin: trustedOrigin },
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: "unauthorized",
    });
  });

  it.each(["/billing", "/ko/billing", "/ko/billing?tab=invoices"])(
    "creates customer portal sessions for authenticated users (%s)",
    async (returnPath) => {
      authMocks.readSession.mockResolvedValueOnce(signedIn);
      const billingService = fakeBillingService();
      const app = createTestApp(billingService);

      const response = await app.request("/v1/billing/portal", {
        method: "POST",
        headers: {
          origin: trustedOrigin,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          returnPath,
        }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        url: "https://polar.example/portal",
      });
      expect(billingService.createCustomerPortalSession).toHaveBeenCalledWith(
        "user-1",
        returnPath,
        undefined,
      );
    },
  );

  it("requires authentication for billing changes", async () => {
    authMocks.readSession.mockResolvedValueOnce(null);
    const app = createTestApp();

    const response = await app.request("/v1/billing/change", {
      method: "POST",
      headers: {
        origin: trustedOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        planId: "starter",
        billingInterval: "annual",
      }),
    });

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({
      error: "unauthorized",
    });
  });

  it("changes the subscription plan for authenticated users", async () => {
    authMocks.readSession.mockResolvedValueOnce(signedIn);
    const status = {
      planId: "starter" as const,
      billingInterval: "annual" as const,
      active: true,
      status: "active",
      cancelAtPeriodEnd: false,
      periodEnd: "2027-05-08T00:00:00.000Z",
      canManageBilling: true,
    };
    const billingService = fakeBillingService({
      changeSubscriptionPlan: vi.fn(async () => status),
    });
    const app = createTestApp(billingService);

    const response = await app.request("/v1/billing/change", {
      method: "POST",
      headers: {
        origin: trustedOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        planId: "starter",
        billingInterval: "annual",
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(status);
    expect(billingService.changeSubscriptionPlan).toHaveBeenCalledWith({
      userId: "user-1",
      planId: "starter",
      billingInterval: "annual",
    });
  });

  it("rejects billing change requests without a billing interval", async () => {
    authMocks.readSession.mockResolvedValueOnce(signedIn);
    const billingService = fakeBillingService();
    const app = createTestApp(billingService);

    const response = await app.request("/v1/billing/change", {
      method: "POST",
      headers: {
        origin: trustedOrigin,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        planId: "starter",
      }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "bad_request",
    });
    expect(billingService.changeSubscriptionPlan).not.toHaveBeenCalled();
  });

  it("returns not found when a billing customer is missing", async () => {
    authMocks.readSession.mockResolvedValueOnce(signedIn);
    const billingService = fakeBillingService({
      createCustomerPortalSession: vi.fn(() => {
        throw apiError(404, "billing_customer_not_found", "billing customer was not found");
      }),
    });
    const app = createTestApp(billingService);

    const response = await app.request("/v1/billing/portal", {
      method: "POST",
      headers: { origin: trustedOrigin },
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: "billing_customer_not_found",
    });
  });
});

function createTestApp(billingService = fakeBillingService()): Hono {
  const app = new Hono();
  registerBillingRoutes(app, {
    sessionReader: authMocks,
    requireTrustedWriteOrigin: createRequireTrustedWriteOrigin([trustedOrigin]),
    billingService,
  });
  app.onError((error, c) => mapBillingApplicationError(error) ?? onError(error, c));
  return app;
}

function fakeBillingService(overrides: Partial<BillingService> = {}): BillingService {
  return {
    createCheckout: vi.fn<BillingService["createCheckout"]>(),
    readBillingStatus: vi.fn<BillingService["readBillingStatus"]>(),
    changeSubscriptionPlan: vi.fn<BillingService["changeSubscriptionPlan"]>(),
    createCustomerPortalSession: vi.fn(async () => ({
      url: "https://polar.example/portal",
    })),
    ...overrides,
  };
}
