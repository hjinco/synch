import type { CloudflareRuntimeEnv } from "../../runtimes/cloudflare/config";
import type { PolarProductIdEnv } from "../../../server/modules/billing/managed";
import type { SubscriptionPolicyRefreshMessage } from "../../../server/modules/subscription";
import type { VaultPurgeMessage, VaultRetentionEmailMessage } from "../../../server/modules/vault";

export type ManagedEnv = CloudflareRuntimeEnv & PolarProductIdEnv & {
	ADMIN_TOKEN?: string;
	POLAR_ACCESS_TOKEN?: string;
	POLAR_WEBHOOK_SECRET?: string;
	POLAR_SANDBOX?: string;
	VAULT_PURGE_QUEUE?: Queue<VaultPurgeMessage>;
	POLICY_REFRESH_QUEUE?: Queue<SubscriptionPolicyRefreshMessage>;
	RETENTION_NOTIFICATION_QUEUE?: Queue<VaultRetentionEmailMessage>;
};
