import { check, SyncCoordinatorApplicationError } from "../errors";

// Serialize retries of the same physical write. Unrelated generations never wait.
export class UploadLocks {
  private readonly queues = new Map<string, Set<() => void>>();

  async run<T>(
    generation: string,
    operation: (waited: boolean) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    check(!signal?.aborted, "upload_cancelled");
    const existing = this.queues.get(generation);
    const queue = existing ?? new Set<() => void>();
    if (!existing) {
      this.queues.set(generation, queue);
    } else {
      await new Promise<void>((resolve, reject) => {
        const resume = () => {
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          queue.delete(resume);
          reject(new SyncCoordinatorApplicationError("upload_cancelled"));
        };
        queue.add(resume);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    try {
      // Cancellation can race the hand-off from a previous holder.
      check(!signal?.aborted, "upload_cancelled");
      return await operation(!!existing);
    } finally {
      const next = queue.values().next().value;
      if (next) {
        queue.delete(next);
        next();
      } else {
        this.queues.delete(generation);
      }
    }
  }
}
