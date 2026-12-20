import type { CloudflareRuntimeEnv } from "../../runtimes/cloudflare/config";
import { communityHistoryRetentionDays } from "../../editions/community";

export type CommunityEnv = CloudflareRuntimeEnv & {
  VERSION_HISTORY_RETENTION_DAYS?: number | string;
};

export function readVersionHistoryRetentionDays(
  env: Pick<CommunityEnv, "VERSION_HISTORY_RETENTION_DAYS">,
) {
  if (env.VERSION_HISTORY_RETENTION_DAYS === undefined) return undefined;
  const result = communityHistoryRetentionDays.safeParse(env.VERSION_HISTORY_RETENTION_DAYS);
  if (!result.success)
    throw new Error("VERSION_HISTORY_RETENTION_DAYS must be an integer between 1 and 36500");
  return result.data;
}
