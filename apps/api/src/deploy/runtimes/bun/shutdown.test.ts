import { Database } from "bun:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { serveBun } from "./server";
import { shutdownBunServer } from "./shutdown";
import { BunTasks } from "./tasks";

function listen(
  fetch: (request: Request) => Promise<Response>,
  requestTimeoutMs = 300_000,
  workers = new BunTasks(),
) {
  const unused = (): never => {
    throw new Error("unexpected WebSocket upgrade");
  };
  const server = serveBun({
    hostname: "127.0.0.1",
    port: 0,
    requestTimeoutMs,
    runtime: () => ({
      coordinatorNamespace: { getOrCreateRuntime: unused },
      syncTokenVerifier: { verifySyncToken: unused },
      stopWorkers: () => workers.drain(),
      fetch,
    }),
  });
  onTestFinished(() => server.terminate());
  return server;
}

it("allows slow responses after receiving the entire request with or without a body", async () => {
  const server = listen(async (request) => {
    await request.text();
    // Bun rounds short idle timeouts to multi-second timer ticks.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return new Response("done");
  }, 1_000);
  await Promise.all(
    [{}, { method: "POST", body: "complete" }].map(async (init) => {
      const response = await fetch(server.url.href, init);
      expect(await response.text()).toBe("done");
    }),
  );
});

describe("shutdownBunServer", () => {
  it("stops scheduling workers and waits for every in-flight run, including failures", async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const workers = new BunTasks();
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const purge = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const refresh = vi.fn(async () => {});
    workers.every(100, "purge", purge);
    workers.every(100, "refresh", refresh);
    const server = listen(async () => new Response(), 300_000, workers);
    await vi.advanceTimersByTimeAsync(200);
    const dispose = vi.fn();
    const shutdown = shutdownBunServer({ server, dispose, timeoutMs: 1_000 });
    expect(server.close()).toBe(server.close());
    const error = new Error("worker failed");
    second.reject(error);
    await vi.advanceTimersByTimeAsync(500);
    expect(log).toHaveBeenCalledWith("purge failed", error);
    expect(purge).toHaveBeenCalledTimes(2);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(dispose).not.toHaveBeenCalled();
    first.resolve();
    expect(await shutdown).toEqual({ forced: false });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it.each(["connected", "disconnected"])(
    "waits for a %s HTTP handler before disposing storage",
    async (mode) => {
      const started = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const server = listen(async (request) => {
        request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
        started.resolve();
        await release.promise;
        return new Response("done");
      });

      const controller = new AbortController();
      const response = fetch(server.url.href, { signal: controller.signal }).then(
        (result) => result.text(),
        () => null,
      );
      await started.promise;
      if (mode === "disconnected") {
        controller.abort();
        await aborted.promise;
      }
      const dispose = vi.fn();
      const shutdown = shutdownBunServer({ server, dispose, timeoutMs: 1_000 });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(dispose).not.toHaveBeenCalled();
      release.resolve();
      expect(await response).toBe(mode === "connected" ? "done" : null);
      expect(await shutdown).toEqual({ forced: false });
      expect(dispose).toHaveBeenCalledOnce();
    },
  );

  it("allows an aborted HTTP handler to finish using SQLite after both deadlines", async () => {
    const db = new Database(":memory:");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const aborted = Promise.withResolvers<void>();
    const disposed = Promise.withResolvers<void>();
    const results: unknown[] = [];
    const server = listen(async (request) => {
      request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
      started.resolve();
      await release.promise;
      results.push(db.query("SELECT 1 AS ok").get());
      return new Response("done");
    });
    const response = fetch(server.url.href).catch(() => null);
    await started.promise;
    const dispose = vi.fn(() => {
      db.close(true);
      disposed.resolve();
    });
    const result = await shutdownBunServer({ server, dispose, timeoutMs: 20, forceSettleMs: 20 });
    expect(result).toEqual({ forced: true, error: expect.any(Error) });
    await aborted.promise;
    expect(dispose).not.toHaveBeenCalled();
    release.resolve();
    await disposed.promise;
    expect(results).toEqual([{ ok: 1 }]);
    expect(dispose).toHaveBeenCalledOnce();
    await response;
  });

  it("waits for work released by a forced disconnect and disposes exactly once", async () => {
    const closing = Promise.withResolvers<void>();
    const server = {
      close: vi.fn(() => closing.promise),
      terminate: vi.fn(async () => closing.resolve()),
    };
    const dispose = vi.fn();
    const result = await shutdownBunServer({ server, dispose, timeoutMs: 5 });
    expect(result).toEqual({ forced: true });
    expect(server.close).toHaveBeenCalledOnce();
    expect(server.terminate).toHaveBeenCalledOnce();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("bounds a stalled storage shutdown without retrying disposal", async () => {
    const server = { close: async () => {}, terminate: async () => {} };
    const dispose = vi.fn(() => new Promise<void>(() => {}));
    const result = await shutdownBunServer({ server, dispose, timeoutMs: 5, forceSettleMs: 5 });
    expect(result).toEqual({ forced: true, error: expect.any(Error) });
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("reports a failed shutdown after terminating the remaining connections", async () => {
    const error = new Error("close failed");
    const server = {
      close: vi.fn(async () => {
        throw error;
      }),
      terminate: vi.fn(async () => {}),
    };
    const dispose = vi.fn();
    expect(await shutdownBunServer({ server, dispose })).toEqual({ forced: true, error });
    expect(server.terminate).toHaveBeenCalledOnce();
    expect(dispose).not.toHaveBeenCalled();
  });
});
