import { CoordinatorClient } from "../../../server/modules/sync";
import { runSharingMaintenance } from "../../../server/composition/sharing";
import { createDb } from "./app-db";
import type { CloudflareRuntimeEnv } from "./config";

import { createVaultPurgeWorker } from "../../../server/composition/vault";
import type { RetentionEmailQueue } from "../../../server/modules/vault";

export const SHARING_REFRESH_CRON = "*/5 * * * *";

export async function runSharingRefreshSchedule(
  env: CloudflareRuntimeEnv,
  notices?: RetentionEmailQueue,
): Promise<void> {
  const db = createDb(env.DB);
  const coordinator = new CoordinatorClient(env.SYNC_COORDINATOR);
  const results = await Promise.allSettled([
    runSharingMaintenance(db, coordinator),
    createVaultPurgeWorker(db, coordinator, notices).run(),
  ]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
}
