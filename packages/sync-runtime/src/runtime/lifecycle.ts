import { hostTimers } from "@synch/sync-transport/platform";
import type { ReconcileOnceResult } from "../local/reconcile/reconcile";

interface PollingDeps {
  active(): boolean;
  enabled(): boolean;
  ready(): boolean;
  reconcile(): Promise<ReconcileOnceResult>;
  notify(): void;
  onError(error: unknown): void;
}

/** Hidden folders and vault configuration may change without a watcher event. */
export class ReconcilePolling {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly deps: PollingDeps) {}

  start(): void {
    if (!this.deps.active() || this.timer !== null || !this.deps.enabled()) return;
    this.timer = hostTimers().setInterval(() => { void this.poll(); }, 60_000);
  }

  stop(): void {
    if (this.timer === null) return;
    hostTimers().clearInterval(this.timer);
    this.timer = null;
  }

  private async poll(): Promise<void> {
    if (this.running || !this.deps.enabled() || !this.deps.ready()) return;
    this.running = true;
    try {
      const result = await this.deps.reconcile();
      if (result.filesQueuedForUpsert > 0 || result.filesQueuedForDelete > 0) this.deps.notify();
    } catch (error) {
      this.deps.onError(error);
    } finally {
      this.running = false;
    }
  }
}
