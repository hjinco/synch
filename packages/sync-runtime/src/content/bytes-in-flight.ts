import { wasmRuntime } from "../wasm";

export const MAX_BYTES_IN_FLIGHT = 512 * 1024 * 1024;

export interface BytesInFlightBudgetLike {
  readonly maxBytes: number;
  readonly pendingReservations: number;
  tryAcquire(bytes: number): boolean;
  acquire(bytes: number): Promise<void>;
  release(bytes: number): void;
  resizeReservation(previous: number, next: number): void;
  withReservation<T>(bytes: number, work: () => Promise<T>): Promise<T>;
  dispose?(reason?: unknown): void;
}

interface WaitingReservation {
  resolve: () => void;
  reject: (reason?: unknown) => void;
}

/**
 * Limits estimated working bytes held by active sync operations. Files larger than the
 * normal budget are admitted exclusively when no other reservation is active.
 */
export class BytesInFlightBudget implements BytesInFlightBudgetLike {
  private readonly budget;
  private readonly waiting: WaitingReservation[] = [];
  private disposedError: Error | null = null;

  constructor(readonly maxBytes = MAX_BYTES_IN_FLIGHT) {
    this.budget = new (wasmRuntime().ByteBudget)(maxBytes);
  }

  get bytesInFlight(): number { return this.budget.reserved; }
  get pendingReservations(): number { return this.waiting.length; }

  tryAcquire(bytes: number): boolean {
    if (this.disposedError) throw this.disposedError;
    return this.budget.acquire(bytes, false);
  }

  async acquire(bytes: number): Promise<void> {
    if (this.disposedError) throw this.disposedError;
    if (this.budget.acquire(bytes, true)) return;
    await new Promise<void>((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  resizeReservation(previous: number, next: number): void {
    this.wake(this.budget.resize(previous, next));
  }

  release(bytes: number): void {
    this.wake(this.budget.release(bytes));
  }

  private wake(count: number): void {
    for (const waiter of this.waiting.splice(0, count)) waiter.resolve();
  }

  async withReservation<T>(bytes: number, work: () => Promise<T>): Promise<T> {
    await this.acquire(bytes);
    try {
      return await work();
    } finally {
      this.release(bytes);
    }
  }

  dispose(reason: unknown = new Error("Bytes-in-flight budget was disposed.")): void {
    if (this.disposedError) {
      return;
    }

    this.disposedError = toError(reason);
    this.budget.cancelWaiters();
    for (const waiter of this.waiting.splice(0)) waiter.reject(this.disposedError);
  }
}

function toError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }

  return new Error(
    typeof reason === "string" ? reason : "Bytes-in-flight budget was disposed.",
  );
}
