import type { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";
import type { SyncLocalReconcileService } from "../local/reconcile/reconcile";
import type { SyncPullService } from "../pull/pipeline";
import type { SyncPushService } from "../push/pipeline";
import type { SyncRealtimeSession } from "../remote/realtime/protocol";
import type { SyncAutoLoopDeps } from "../scheduler/contracts";
import type { ConfigRestore } from "./config-restore";
import type { FileSelection } from "./file-selection";
import type { LocalWork } from "./local-work";

type ScheduledOperations = Required<Pick<SyncAutoLoopDeps,
  "pushPendingMutations" | "pullOnce" | "recoverEntryStates" |
  "unblockFileSizeBlockedMutations" | "hasNewlyIncludedFiles"
>>;

export function createReconcile(
  local: LocalWork,
  selection: FileSelection,
  scan: SyncLocalReconcileService,
  notify: (active: boolean) => void,
) {
  return async () => {
    notify(true);
    try {
      return await local.run(() => selection.scan(check => scan.reconcileOnce(check)));
    } finally {
      notify(false);
    }
  };
}

export function createSyncOperations({
  activity, selection, local, config, reconcile, push, pull, notifyBlocked,
}: {
  activity: SyncActivityReporter;
  selection: FileSelection;
  local: LocalWork;
  config: ConfigRestore;
  reconcile: () => Promise<unknown>;
  push: SyncPushService;
  pull: SyncPullService;
  notifyBlocked: () => void;
}) {
  const scheduler: ScheduledOperations = {
    hasNewlyIncludedFiles: async () => config.hasPending() || await pull.hasNewlyIncludedFiles(),
    pushPendingMutations: (session, shouldYield, options) =>
      activity.run("push", async report => {
        await selection.ensureScanned(reconcile);
        selection.assertScanned();
        await pull.recoverPendingWrites();
        return push.pushPendingMutations(session, report, shouldYield, options);
      }),
    unblockFileSizeBlockedMutations: session =>
      activity.run("local", async () => {
        const count = await push.unblockFileSizeBlockedMutations(session.maxFileSizeBytes);
        if (count > 0) notifyBlocked();
        return count;
      }),
    pullOnce: (session, mode) =>
      activity.run("pull", async report => {
        if (mode !== "read-only") await selection.ensureScanned(reconcile);
        const result = await pull.pullOnce(session, report, mode);
        if (mode !== "read-only") await config.afterPull();
        return result;
      }),
    recoverEntryStates: (session, ids) =>
      activity.run("pull", async report => {
        await selection.ensureScanned(reconcile);
        await pull.recoverEntryStates(session, ids, report);
      }),
  };

  return {
    scheduler,
    async runHistoryMutation<T>(work: () => Promise<T>, assertOpen: () => void) {
      await selection.ensureScanned(reconcile);
      assertOpen();
      return local.run(work);
    },
    pullForHistory: (session: SyncRealtimeSession) =>
      activity.run("pull", async report => {
        selection.assertScanned();
        await pull.pullOnce(session, report);
      }),
  };
}
