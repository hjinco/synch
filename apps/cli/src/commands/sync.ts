import type { CliAppContext } from "../app/context";
import { describeError } from "../app/context";

export async function runSync(ctx: CliAppContext): Promise<number> {
  await ctx.initializeAuth();
  ctx.requireVerifiedAuth();
  await ctx.openVaultSession();

  ctx.logger.log(`Syncing ${ctx.vaultPath} ...`);
  const result = await ctx.runtime.syncOnce((scan) => {
    ctx.logger.log(
      `Scanned ${scan.filesScanned} files (${scan.filesQueuedForUpsert} to upload, ${scan.filesQueuedForDelete} to delete).`,
    );
  });

  if (!result.complete) {
    const lastError = ctx.takeLastSyncError();
    ctx.logger.error(
      lastError
        ? `Sync did not complete: ${describeError(lastError)}`
        : "Sync did not complete; changes are still pending. Try again.",
    );
    return 1;
  }

  ctx.logger.log(
    `Sync complete (${ctx.syncProgress.completedEntries}/${ctx.syncProgress.totalEntries} entries).`,
  );
  return 0;
}
