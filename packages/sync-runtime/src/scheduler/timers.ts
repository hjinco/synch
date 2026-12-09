import { hostTimers } from "@synch/sync-transport/platform";
import type { Timer } from "./contracts";

export class AutoSyncTimers {
  private readonly cancel = new Map<Timer, () => void>();

  has(timer: Timer) {
    return this.cancel.has(timer);
  }

  set(timer: Timer, delay?: number, tick?: () => void) {
    this.cancel.get(timer)?.();
    this.cancel.delete(timer);
    if (delay === undefined || !tick) return;

    const clock = hostTimers();
    const repeat = timer === "poll";
    const fire = () => {
      if (this.cancel.get(timer) !== cancel) return;
      if (!repeat) this.cancel.delete(timer);
      tick();
    };
    const handle = repeat ? clock.setInterval(fire, delay) : clock.setTimeout(fire, delay);
    const cancel = () => repeat ? clock.clearInterval(handle) : clock.clearTimeout(handle);
    this.cancel.set(timer, cancel);
  }
}
