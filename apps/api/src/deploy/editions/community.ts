import { z } from "zod";
import { getSubscriptionPlanPolicy } from "../../server/modules/subscription";

export const communityHistoryRetentionDays = z.coerce
  .number()
  .int()
  .min(1)
  .max(36_500)
  .default(getSubscriptionPlanPolicy("self_hosted").limits.versionHistoryRetentionDays);

export const communityAuth = { signUpAccess: "allowlist", emailVerification: "disabled" } as const;

export function communityPolicy(retentionDays?: number) {
  const base = getSubscriptionPlanPolicy("self_hosted");
  const limits = {
    ...base.limits,
    versionHistoryRetentionDays: retentionDays ?? base.limits.versionHistoryRetentionDays,
  };
  return {
    policyReader: { readOrganizationPolicy: async () => ({ ...base, limits }) },
    configuredLimits: limits,
  };
}
