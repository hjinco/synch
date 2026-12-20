import type { serveBun } from "./server";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const DEFAULT_FORCE_SETTLE_MS = 1_000;

export interface ShutdownResult {
  forced: boolean;
  error?: unknown;
}

/**
 * A timeout can force the transport closed, but it cannot cancel JavaScript
 * work. Keep disposal chained to the drain even after the final deadline.
 */
export async function shutdownBunServer(input: {
  server: Pick<ReturnType<typeof serveBun>, "close" | "terminate">;
  dispose: () => void | Promise<void>;
  timeoutMs?: number;
  forceSettleMs?: number;
}): Promise<ShutdownResult> {
  async function closeAndDispose() {
    await input.server.close();
    await input.dispose();
  }
  const closing = closeAndDispose().then(
    () => ({ status: "closed" as const }),
    (error: unknown) => ({ status: "failed" as const, error }),
  );

  const result = await withTimeout(closing, input.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS, {
    status: "timed_out" as const,
  });

  if (result.status === "closed") return { forced: false };

  const forced = Promise.all([closing, input.server.terminate()]).then(
    ([result]) => result,
    (error: unknown) => ({ status: "failed" as const, error }),
  );
  const settled = await withTimeout(forced, input.forceSettleMs ?? DEFAULT_FORCE_SETTLE_MS, result);
  if (settled.status === "failed") return { forced: true, error: settled.error };
  if (settled.status === "timed_out") {
    return { forced: true, error: new Error("Shutdown deadline exceeded with work still pending") };
  }
  return { forced: true };
}

async function withTimeout<T, U>(
  task: Promise<T>,
  timeoutMs: number,
  timeoutValue: U,
): Promise<T | U> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<U>((resolve) => {
        timeout = setTimeout(() => resolve(timeoutValue), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
