import { hostTimers } from "@synch/sync-transport/platform";
import type { Timer } from "../wasm/scheduler-ports";

export class AutoSyncTimers {
  private readonly cancel = new Map<Timer, () => void>();

  constructor(private readonly tick: (timer: Timer) => void) {}

  has(timer: Timer) {
    return this.cancel.has(timer);
  }

  set(timer: Timer, delay?: number) {
    this.cancel.get(timer)?.();
    this.cancel.delete(timer);
    if (delay === undefined) return;

    const clock = hostTimers();
    const repeat = timer === "poll";
    const fire = () => {
      if (this.cancel.get(timer) !== cancel) return;
      if (!repeat) this.cancel.delete(timer);
      this.tick(timer);
    };
    const handle = repeat ? clock.setInterval(fire, delay) : clock.setTimeout(fire, delay);
    const cancel = () => repeat ? clock.clearInterval(handle) : clock.clearTimeout(handle);
    this.cancel.set(timer, cancel);
  }
}
