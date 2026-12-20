import { SyncCoordinatorApplicationError } from "../errors";

/** Per-vault admission for sync data requests. Control traffic stays independent. */
export class VaultActivity {
  private lastFinishedAt = -Infinity;
  private running = 0;
  private closed = false;
  private held?: PromiseWithResolvers<void>;
  private drained?: PromiseWithResolvers<void>;

  get isPaused() {
    return !!this.held;
  }

  get isClosed() {
    return this.closed;
  }

  constructor(private readonly now: () => number) {}

  async run<T>(
    operation: (waited: boolean) => T | Promise<T>,
    admission: "normal" | "during-quota-pause" = "normal",
  ): Promise<T> {
    // Finishing admitted I/O and releasing or renewing existing leases
    // cannot add a reservation. Shutdown still rejects and drains them.
    const hold = admission === "normal" ? this.held : undefined;
    if (hold) await hold.promise;
    if (this.closed) throw new SyncCoordinatorApplicationError("not_found");
    this.running++;
    try {
      return await operation(!!hold);
    } finally {
      this.lastFinishedAt = this.now();
      if (--this.running === 0) {
        this.drained?.resolve();
        this.drained = undefined;
      }
    }
  }

  // Close admission before checking the count so new work cannot join the drain.
  pause() {
    if (this.held) throw new Error("vault admission already paused");
    this.held = Promise.withResolvers<void>();
    return { drained: this.whenDrained(), resumed: this.held.promise };
  }

  resume() {
    this.held?.resolve();
    this.held = undefined;
  }

  close() {
    this.closed = true;
    this.resume();
    return this.whenDrained();
  }

  private whenDrained() {
    if (!this.running) return Promise.resolve();
    this.drained ??= Promise.withResolvers<void>();
    return this.drained.promise;
  }

  lastActiveAt(now: number) {
    return this.running ? now : this.lastFinishedAt;
  }
}
