import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";

import type { SessionReader } from "../auth";
import { apiError } from "../../http/errors";
import { createEnsureAuthenticatedSession } from "../../platform/http/authenticated-session";
import { SUBSCRIPTION_BILLING_INTERVALS, SUBSCRIPTION_PLAN_IDS } from "../subscription";
import type { BillingService } from "./service";
import { isValidBillingPortalReturnPath } from "./return-path";

const organizationId = z.string().min(1).optional();
const billingInterval = z.enum(SUBSCRIPTION_BILLING_INTERVALS);
const planId = z.enum(SUBSCRIPTION_PLAN_IDS);
const changeRequest = z.strictObject({ organizationId, billingInterval, planId });
const checkoutRequest = z.strictObject({
  organizationId,
  billingInterval: billingInterval.default("monthly"),
  planId: planId.default("starter"),
});
const portalRequest = z.strictObject({
  organizationId,
  returnPath: z.string().default("/billing"),
});

export function registerBillingRoutes(
  app: Hono,
  {
    sessionReader,
    billingService,
    requireTrustedWriteOrigin,
  }: {
    sessionReader: SessionReader;
    billingService: BillingService;
    requireTrustedWriteOrigin: MiddlewareHandler;
  },
): void {
  const signedIn = createEnsureAuthenticatedSession(sessionReader);

  app.post("/v1/billing/checkout", requireTrustedWriteOrigin, signedIn, async (c) => {
    const plan = await readBillingRequest(
      c.req.raw,
      checkoutRequest,
      "invalid checkout request",
      true,
    );
    const { id, email } = c.var.user;
    return c.json(await billingService.createCheckout({ userId: id, email, ...plan }));
  });

  app.post("/v1/billing/change", requireTrustedWriteOrigin, signedIn, async (c) => {
    const plan = await readBillingRequest(
      c.req.raw,
      changeRequest,
      "invalid billing change request",
    );
    return c.json(await billingService.changeSubscriptionPlan({ userId: c.var.user.id, ...plan }));
  });

  app.get("/v1/billing/status", signedIn, async (c) =>
    c.json(await billingService.readBillingStatus(c.var.user.id, c.req.query("organizationId"))),
  );

  app.post("/v1/billing/portal", requireTrustedWriteOrigin, signedIn, async (c) => {
    const { organizationId, returnPath } = await readBillingRequest(
      c.req.raw,
      portalRequest,
      "invalid billing portal request",
      true,
    );
    if (!isValidBillingPortalReturnPath(returnPath)) {
      throw apiError(400, "bad_request", "invalid billing portal return path");
    }
    return c.json(
      await billingService.createCustomerPortalSession(
        c.var.user.id,
        returnPath,
        organizationId ?? c.req.query("organizationId"),
      ),
    );
  });
}

async function readBillingRequest<T>(
  request: Request,
  schema: z.ZodType<T>,
  message: string,
  allowEmpty = false,
): Promise<T> {
  const body: unknown =
    allowEmpty && !request.headers.get("content-type")
      ? {}
      : await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw apiError(400, "bad_request", message);
  return parsed.data;
}
