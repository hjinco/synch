import { z } from "zod";
import { getSubscriptionPlanPolicy } from "../../server/features/subscription/domain/policy";
import type { AppDb } from "../../server/db/client";
import { DrizzleVaultStore } from "../../server/features/vault/adapters/outbound/drizzle-vault-store";
import { InlineVaultPurgeQueue } from "../../server/features/vault/adapters/outbound/inline-purge-queue";
import type { CoordinatorPurgeTransport } from "../../server/features/vault/adapters/outbound/coordinator-purge-writer";
import { createVaultPurgeService } from "../../server/composition/features/create-vault-feature";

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
