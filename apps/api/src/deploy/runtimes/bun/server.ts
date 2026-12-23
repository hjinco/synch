import { serve } from "bun";
import { BunTasks } from "./tasks";
import { createBunWebSockets, type SocketData, type UpgradeRuntime } from "./websocket";

interface HttpRuntime extends UpgradeRuntime {
  fetch(request: Request): Response | Promise<Response>;
  stopWorkers(): Promise<void>;
}

export function serveBun(options: {
  hostname: string;
  port: number;
  requestTimeoutMs: number;
  runtime: () => HttpRuntime | undefined;
}) {
  const tasks = new BunTasks();
  let closing = false;
  const sockets = createBunWebSockets(tasks.track);
  const server = serve<SocketData>({
    hostname: options.hostname,
    port: options.port,
    development: false,
    // Self-hosted legacy attachments may exceed Bun's default 128 MiB.
    // The API applies vault policy and verifies lengths as the body streams.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    idleTimeout: Math.min(60, Math.ceil(options.requestTimeoutMs / 1000)),
    websocket: sockets.websocket,
    fetch(request, server) {
      const runtime = options.runtime();
      if (closing || !runtime) return new Response(null, { status: 503 });
      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        return tasks.track(sockets.upgrade(request, server, runtime));
      }
      // Header reception is over. Only reading a body has a deadline.
      // A slow storage read can legitimately take longer than that.
      server.timeout(request, 0);
      if (!request.body) {
        const response = runtime.fetch(request);
        return response instanceof Response ? response : tasks.track(response);
      }
      return tasks.track(receiveBody(request, runtime, options.requestTimeoutMs));
    },
  });

  async function drain() {
    closing = true;
    await Promise.all([
      options.runtime()?.stopWorkers(),
      server.stop(false),
      sockets.close(1012, "server restarting"),
    ]);
    // Closing a WebSocket can enqueue presence and session cleanup.
    await tasks.drain();
  }

  let draining: Promise<void> | undefined;
  return {
    url: server.url,
    hostname: server.hostname,
    port: server.port,
    close() {
      return (draining ??= drain());
    },
    terminate() {
      closing = true;
      sockets.terminate();
      return server.stop(true);
    },
  };
}

async function receiveBody(request: Request, runtime: HttpRuntime, timeoutMs: number) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([request.signal, deadline.signal]);
  const timeout = setTimeout(() => deadline.abort(), timeoutMs);
  let complete = false;
  const body = request.body!.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush() {
        complete = true;
        clearTimeout(timeout);
      },
    }),
    { signal },
  );
  try {
    const response = await runtime.fetch(
      new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body,
        signal,
      }),
    );
    if (deadline.signal.aborted) return requestTimeout();
    // A rejected upload can leave sent bytes unread on this HTTP/1 connection.
    if (!complete) response.headers.set("connection", "close");
    return response;
  } catch (error) {
    if (deadline.signal.aborted) return requestTimeout();
    throw error;
  } finally {
    clearTimeout(timeout);
    if (!complete && !body.locked) void body.cancel().catch(() => {});
  }
}

function requestTimeout() {
  return new Response(null, { status: 408, headers: { connection: "close" } });
}
