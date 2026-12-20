import { describe, expect, it } from "vitest";
import { getSubscriptionPlanPolicy } from "../../server/modules/subscription/policy";
import { communityPolicy } from "./community";

describe("Community vault policy", () => {
  it.each([undefined, 90])(
    "uses the same limits for new and reopened vaults (retention %s)",
    async (days) => {
      const base = getSubscriptionPlanPolicy("self_hosted");
      const { policyReader, configuredLimits } = communityPolicy(days);
      expect(configuredLimits).toEqual({
        ...base.limits,
        versionHistoryRetentionDays: days ?? base.limits.versionHistoryRetentionDays,
      });
      expect(await policyReader.readOrganizationPolicy()).toEqual({
        ...base,
        limits: configuredLimits,
      });
      expect(getSubscriptionPlanPolicy("self_hosted").limits.versionHistoryRetentionDays).toBe(1);
    },
  );
});
