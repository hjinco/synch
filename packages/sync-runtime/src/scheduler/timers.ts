import { hostTimers } from "@synch/sync-transport/platform";

export type AutoSyncTimerType = "push" | "reconnect" | "syncRetry";
type TimerHandle = ReturnType<typeof setTimeout>;

export class AutoSyncTimers {
  private readonly timers: Partial<Record<AutoSyncTimerType, TimerHandle>> = {};

  has(type: AutoSyncTimerType): boolean {
    return this.timers[type] !== undefined;
  }

  set(type: AutoSyncTimerType, callback: () => void, delayMs: number): void {
    this.clear(type);
    this.timers[type] = hostTimers().setTimeout(() => {
      delete this.timers[type];
      callback();
    }, delayMs);
  }

  clear(type: AutoSyncTimerType): void {
    const timer = this.timers[type];
    if (timer === undefined) {
      return;
    }

    hostTimers().clearTimeout(timer);
    delete this.timers[type];
  }

  clearAll(): void {
    this.clear("push");
    this.clear("reconnect");
    this.clear("syncRetry");
  }
}
