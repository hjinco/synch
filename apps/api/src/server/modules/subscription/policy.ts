export const BYTES_PER_MB = 1_000_000;
export const BYTES_PER_GB = 1_000_000_000;

export const SUBSCRIPTION_PLAN_IDS = ["free", "starter", "plus", "self_hosted"] as const;
export const SUBSCRIPTION_BILLING_INTERVALS = ["monthly", "annual"] as const;

export type SubscriptionPlanId = (typeof SUBSCRIPTION_PLAN_IDS)[number];
export type PaidSubscriptionPlanId = Exclude<SubscriptionPlanId, "free" | "self_hosted">;
export type SubscriptionBillingInterval = (typeof SUBSCRIPTION_BILLING_INTERVALS)[number];
export type SubscriptionProductIdsByPlanId = Partial<
  Record<PaidSubscriptionPlanId, Partial<Record<SubscriptionBillingInterval, string>>>
>;

export type SubscriptionPlanPolicy = {
  id: SubscriptionPlanId;
  name: string;
  badge?: string;
  limits: {
    syncedVaults: number;
    storageLimitBytes: number;
    versionHistoryRetentionDays: number;
  };
  features: {
    snapshots: boolean;
    storageUpgrade: boolean;
  };
};

export type SubscriptionPlanLimitOverrides = {
  syncedVaults?: number | null;
};

export type SubscriptionRecord = {
  productId?: string;
  status: string;
  periodEnd: Date | null;
};

export type SubscriptionAccess = {
  planId: PaidSubscriptionPlanId;
  billingInterval: SubscriptionBillingInterval;
};

export const SUBSCRIPTION_PLAN_POLICIES = {
  free: {
    id: "free",
    name: "Sync Free",
    limits: {
      syncedVaults: 1,
      storageLimitBytes: 30 * BYTES_PER_MB,
      versionHistoryRetentionDays: 1,
    },
    features: {
      snapshots: true,
      storageUpgrade: false,
    },
  },
  starter: {
    id: "starter",
    name: "Sync Starter",
    badge: "$1/month",
    limits: {
      syncedVaults: 1,
      storageLimitBytes: BYTES_PER_GB,
      versionHistoryRetentionDays: 30,
    },
    features: {
      snapshots: true,
      storageUpgrade: false,
    },
  },
  plus: {
    id: "plus",
    name: "Sync Plus",
    limits: {
      syncedVaults: 3,
      storageLimitBytes: 5 * BYTES_PER_GB,
      versionHistoryRetentionDays: 365,
    },
    features: { snapshots: true, storageUpgrade: false },
  },
  self_hosted: {
    id: "self_hosted",
    name: "Self Hosted",
    limits: {
      syncedVaults: 0,
      storageLimitBytes: 0,
      versionHistoryRetentionDays: 1,
    },
    features: {
      snapshots: true,
      storageUpgrade: false,
    },
  },
} as const satisfies Record<SubscriptionPlanId, SubscriptionPlanPolicy>;

export function getSubscriptionPlanPolicy(planId: SubscriptionPlanId): SubscriptionPlanPolicy {
  return SUBSCRIPTION_PLAN_POLICIES[planId];
}

export function applySubscriptionPlanLimitOverrides(
  policy: SubscriptionPlanPolicy,
  overrides: SubscriptionPlanLimitOverrides,
): SubscriptionPlanPolicy {
  return {
    ...policy,
    limits: {
      syncedVaults: overrides.syncedVaults ?? policy.limits.syncedVaults,
      storageLimitBytes: policy.limits.storageLimitBytes,
      versionHistoryRetentionDays: policy.limits.versionHistoryRetentionDays,
    },
  };
}

const ACTIVE_ACCESS_STATUSES = new Set(["active", "trialing"]);
const PERIOD_ACCESS_STATUSES = new Set(["canceled", "past_due", "unpaid"]);

export type SubscriptionAccessConfig = {
  productIdsByPlanId?: SubscriptionProductIdsByPlanId;
};

export function subscriptionGrantsAccess(
  subscription: SubscriptionRecord | undefined,
  now: number,
): boolean {
  if (!subscription) {
    return false;
  }
  if (ACTIVE_ACCESS_STATUSES.has(subscription.status)) {
    return !subscription.periodEnd || subscription.periodEnd.getTime() > now;
  }
  if (!PERIOD_ACCESS_STATUSES.has(subscription.status)) {
    return false;
  }

  return !!subscription.periodEnd && subscription.periodEnd.getTime() > now;
}

export function subscriptionAccess(
  subscription: SubscriptionRecord | undefined,
  config: SubscriptionAccessConfig,
  now: number,
): SubscriptionAccess | null {
  if (!subscription || !subscriptionGrantsAccess(subscription, now)) {
    return null;
  }

  const productIdsByPlanId = config.productIdsByPlanId ?? {};
  for (const [planId, productIdsByInterval] of Object.entries(productIdsByPlanId)) {
    for (const [billingInterval, productId] of Object.entries(productIdsByInterval ?? {})) {
      if (productId && subscription.productId === productId) {
        return {
          planId: planId as PaidSubscriptionPlanId,
          billingInterval: billingInterval as SubscriptionBillingInterval,
        };
      }
    }
  }

  return null;
}

/** Organization sharing entitlement; zero member limit means unrestricted. */
export function organizationSharingPolicy(planId: SubscriptionPlanId) {
  return {
    enabled: planId === "plus" || planId === "self_hosted",
    memberLimit: planId === "self_hosted" ? 0 : 3,
  };
}

export type SubscriptionPolicyData = {
  subscriptions: SubscriptionRecord[];
  organization: SubscriptionPlanLimitOverrides | null;
};

export function organizationPolicy(
  data: SubscriptionPolicyData,
  config: SubscriptionAccessConfig,
  now: number,
) {
  for (const subscription of data.subscriptions) {
    const access = subscriptionAccess(subscription, config, now);
    if (access) return withOverrides(access.planId);
  }
  return withOverrides("free");

  function withOverrides(planId: SubscriptionPlanId) {
    const plan = getSubscriptionPlanPolicy(planId);
    return data.organization ? applySubscriptionPlanLimitOverrides(plan, data.organization) : plan;
  }
}
