/** A disconnected client or a stopped timer can leave work using storage. */
export class BunTasks {
  private readonly pending = new Set<Promise<unknown>>();
  private readonly timers: ReturnType<typeof setInterval>[] = [];

  readonly track = <T>(task: Promise<T>): Promise<T> => {
    this.pending.add(task);
    const done = () => this.pending.delete(task);
    void task.then(done, done);
    return task;
  };

  every(intervalMs: number, name: string, run: () => Promise<unknown>) {
    const timer = setInterval(() => {
      this.track(Promise.resolve().then(run)).catch((error) =>
        console.error(`${name} failed`, error),
      );
    }, intervalMs);
    timer.unref();
    this.timers.push(timer);
  }

  async drain() {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    while (this.pending.size) await Promise.allSettled(this.pending);
  }
}
