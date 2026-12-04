import { inlineVaultPurge } from "../../../server/composition/vault";
import { createApiApplication } from "../../../server/composition/api";
import { communityAuth, communityPolicy } from "../../editions/community";
import { readVersionHistoryRetentionDays, type CommunityEnv } from "./config";
import { cloudflareHttp, workerFetch } from "../../runtimes/cloudflare/http";
import { CloudflareSyncCoordinator } from "../../runtimes/cloudflare/sync-coordinator";
import { runSharingRefreshSchedule, SHARING_REFRESH_CRON } from "../../runtimes/cloudflare/sharing-refresh";

export class SyncCoordinator extends CloudflareSyncCoordinator {
	constructor(ctx: DurableObjectState, env: Env & Pick<CommunityEnv, "VERSION_HISTORY_RETENTION_DAYS">) {
		super(ctx, env, () => communityPolicy(readVersionHistoryRetentionDays(env)));
	}
}

export function createCommunityApp(env: CommunityEnv, request: Request) {
	const { deps, config } = cloudflareHttp(env, request, communityAuth);
	const { policyReader } = communityPolicy(readVersionHistoryRetentionDays(env));
	return createApiApplication({
		...deps,
		policyReader,
		vaultPurgeQueue: inlineVaultPurge(deps.db, deps.coordinator),
	}, { ...config, billingBaseUrl: config.corsOrigin }).app;
}

export default {
	fetch: workerFetch(createCommunityApp),
	async scheduled(controller, env) {
		if (controller.cron === SHARING_REFRESH_CRON) await runSharingRefreshSchedule(env);
	},
} satisfies ExportedHandler<Env>;
