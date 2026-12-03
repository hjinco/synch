import type { ManagedEnv } from "./config";
import { createApiApplication } from "../../../server/composition/api";
import { readPolarProductIdsByPlanId } from "../../../server/features/billing/adapters/outbound/product-ids";
import { managedAuth, managedBilling, managedPolicy } from "../../editions/managed";
import { parseBooleanBinding } from "../../runtimes/cloudflare/config";
import { cloudflareHttp, workerFetch } from "../../runtimes/cloudflare/http";
import { CloudflareVaultPurgeQueue } from "../../runtimes/cloudflare/purge-queue";
import { CloudflareSubscriptionPolicyRefreshQueue } from "../../runtimes/cloudflare/cloudflare-subscription-policy-refresh-queue";
import { CloudflareSyncCoordinator } from "../../runtimes/cloudflare/sync-coordinator";
import { createQueueConsumer, type QueueMessage } from "./queue";
import { runScheduledTasks } from "./scheduled";

export class SyncCoordinator extends CloudflareSyncCoordinator {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env, (db) => ({ policyReader: managedPolicy(db, readPolarProductIdsByPlanId(env)) }));
	}
}

export function createManagedApp(env: ManagedEnv, request: Request) {
	const { deps, config } = cloudflareHttp(env, request, managedAuth);
	const productIdsByPlanId = readPolarProductIdsByPlanId(env);
	const policyReader = managedPolicy(deps.db, productIdsByPlanId);
	if (!env.VAULT_PURGE_QUEUE) throw new Error("VAULT_PURGE_QUEUE binding is required");
	const billing = managedBilling(deps.db, policyReader, {
		productIdsByPlanId,
		accessToken: env.POLAR_ACCESS_TOKEN,
		webhookSecret: env.POLAR_WEBHOOK_SECRET,
		sandbox: parseBooleanBinding("POLAR_SANDBOX", env.POLAR_SANDBOX, false),
		publicBaseUrl: config.auth.baseURL,
		wwwBaseUrl: config.corsOrigin,
		onSubscriptionUpsert: async (organizationId) => {
			if (!env.POLICY_REFRESH_QUEUE) throw new Error("POLICY_REFRESH_QUEUE binding is required");
			await new CloudflareSubscriptionPolicyRefreshQueue(env.POLICY_REFRESH_QUEUE)
				.enqueueOrganizationPolicyRefresh(organizationId);
		},
	});
	return createApiApplication({
		...deps,
		...billing,
		policyReader,
		vaultPurgeQueue: new CloudflareVaultPurgeQueue(env.VAULT_PURGE_QUEUE),
	}, { ...config, adminToken: env.ADMIN_TOKEN, billingBaseUrl: config.corsOrigin }).app;
}

export default {
	fetch: workerFetch(createManagedApp),
	async queue(batch, env) {
		await createQueueConsumer(env).handleBatch(batch);
	},
	async scheduled(controller, env) {
		await runScheduledTasks(env, controller.cron, controller.scheduledTime);
	},
} satisfies ExportedHandler<Env, QueueMessage>;
