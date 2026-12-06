import type { SyncActivityReporter } from "../diagnostics/sync-activity-reporter";

/** Keep watcher events, scans and restores in order, even after a failed operation. */
export class LocalWork {
  private tail: Promise<void> = Promise.resolve();
  private count = 0;

  constructor(
    private readonly activity: Pick<SyncActivityReporter, "run">,
    private readonly recover: () => Promise<void>,
  ) {}

  get busy(): boolean { return this.count > 0; }
  wait(): Promise<void> { return this.tail; }

  run<T>(work: () => Promise<T>, recovery: "before" | "after" = "before"): Promise<T> {
    this.count += 1;
    const run = this.tail.then(async () => {
      if (recovery === "before") await this.recover();
      const result = await this.activity.run("local", work);
      if (recovery === "after") await this.recover();
      return result;
    });
    const finished = () => { this.count -= 1; };
    this.tail = run.then(finished, finished);
    return run;
  }
}
