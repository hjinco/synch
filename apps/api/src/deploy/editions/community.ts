import { z } from "zod";
import { createVaultPurgeService } from "../../server/composition/features/create-vault-feature";
import type { AppDb } from "../../server/db/client";
import { getSubscriptionPlanPolicy } from "../../server/modules/subscription";
import type { CoordinatorPurgeTransport } from "../../server/modules/vault";
import { DrizzleVaultStore, InlineVaultPurgeQueue } from "../../server/modules/vault";

export const communityHistoryRetentionDays = z.coerce.number().int().min(1).max(36_500)
	.default(getSubscriptionPlanPolicy("self_hosted").limits.versionHistoryRetentionDays);

export const communityAuth = { signUpAccess: "allowlist", emailVerification: "disabled" } as const;

export function communityPolicy(retentionDays?: number) {
	const base = getSubscriptionPlanPolicy("self_hosted");
	const limits = { ...base.limits, versionHistoryRetentionDays: retentionDays ?? base.limits.versionHistoryRetentionDays };
	return {
		policyReader: { readOrganizationPolicy: async () => ({ ...base, limits }) },
		configuredLimits: limits,
	};
}

export function inlineVaultPurge(db: AppDb, coordinator: CoordinatorPurgeTransport) {
	return new InlineVaultPurgeQueue(createVaultPurgeService(new DrizzleVaultStore(db), coordinator));
}
