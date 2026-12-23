import { polar, webhooks } from "@polar-sh/better-auth";
import { createPolarCore, type models } from "@polar-sh/sdk/2026-10";
import type { BetterAuthPlugin } from "better-auth";

import type { BillingProviderConfig } from "../types";
import type { BillingSubscriptionStore } from "../storage/contracts";
import {
  organizationIdFromPolarSubscription,
  toPolarSubscriptionUpsertInput,
} from "./polar-provider";

export function createPolarWebhookPlugin(
  config: BillingProviderConfig,
  store: BillingSubscriptionStore,
): BetterAuthPlugin | null {
  if (!config.accessToken || !config.webhookSecret) {
    return null;
  }

  const client = createPolarCore({
    accessToken: config.accessToken,
    environment: config.sandbox ? "sandbox" : "production",
  });
  const handleSubscription = async (payload: { data: models.Subscription }) => {
    const organizationId = organizationIdFromPolarSubscription(payload.data);
    if (!organizationId) {
      return;
    }
    const stored = await store.upsertPolarSubscription(
      toPolarSubscriptionUpsertInput(payload.data, organizationId),
    );
    if (stored) await config.onSubscriptionUpsert?.(organizationId);
  };

  return polar({
    client,
    use: [
      webhooks({
        secret: config.webhookSecret,
        onSubscriptionUpdated: handleSubscription,
        onSubscriptionRevoked: handleSubscription,
      }),
    ],
  });
}
