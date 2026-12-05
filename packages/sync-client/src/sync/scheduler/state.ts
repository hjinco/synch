import { transition, type LoopEvent, type LoopState, type SyncConnectionState } from "@synch/sync-engine";

export class SyncAutoLoopState {
  private current: LoopState = { connection: "stopped", execution: "idle", generation: 0 };

  constructor(private readonly onConnectionStateChange?: (state: SyncConnectionState) => void) {}

  isActive(): boolean {
    return this.current.connection !== "stopped";
  }

  isLiveAndIdle(): boolean {
    return this.current.connection === "live" && this.current.execution === "idle";
  }

  get generation(): number {
    return this.current.generation;
  }

  isCurrent(generation: number): boolean {
    return this.isActive() && generation === this.generation;
  }

  dispatch(event: LoopEvent): void {
    const { state, notify } = transition(this.current, event);
    this.current = state;
    if (notify) this.onConnectionStateChange?.(notify);
  }
}
