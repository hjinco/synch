import { wasmRuntime } from "../wasm";
import type {
  SyncOperationProgress,
  UserVisibleSyncProgress,
  VaultSyncProgress,
} from "./user-visible-status";

export type SyncActivityKind = "push" | "pull" | "local";
type ProgressReporter = (progress: SyncOperationProgress) => Promise<void>;

interface SyncActivityReporterDeps {
  setProgress: (progress: UserVisibleSyncProgress) => void;
  getBaselineProgress: () => Promise<VaultSyncProgress>;
}

/** Owns both activity lifetimes and their reports, including overlapping work. */
export class SyncActivityReporter {
  private readonly activities = new (wasmRuntime().Activities)();

  constructor(private readonly deps: SyncActivityReporterDeps) {}

  async run<T>(
    kind: SyncActivityKind,
    work: (report: ProgressReporter) => Promise<T>,
  ): Promise<T> {
    const activity = this.begin(kind);
    try {
      return await work(activity.report);
    } finally {
      await activity.finish();
    }
  }

  begin(kind: SyncActivityKind) {
    const id = this.activities.begin(kind !== "local");
    return {
      report: async (progress: SyncOperationProgress) => {
        if (this.activities.report(id, progress)) this.deps.setProgress(progress);
      },
      finish: async () => {
        const next = this.activities.finish(id);
        if (next) this.deps.setProgress(next);
        await this.refreshBaseline();
      },
    };
  }

  async refreshBaseline(): Promise<void> {
    const progress = await this.deps.getBaselineProgress();
    // Check after the asynchronous read: another operation may have started.
    if (this.activities.idle) {
      this.deps.setProgress(progress);
    }
  }
}
