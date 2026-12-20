import { Hono } from "hono";
import { vi } from "vitest";
import { mapSyncCoordinatorApplicationError } from "../../src/server/modules/sync/http/error-mapper";
import { createTransferRoutes } from "../../src/server/modules/sync/v3/routes";
import { author, createTestEngine } from "./vault-engine";
import { createCoordinatorApi } from "../../src/server/modules/sync/coordinator-api";
import { CoordinatorControlMessageHandler } from "../../src/server/modules/sync/websocket/control-message-handler";
import { decodeBlockCommit } from "../../src/server/modules/sync/v3/socket-files";
import { socketServiceMock, testSocketSession } from "./coordinator";
import { uploadFrame } from "./v3-binary";
import { id, mutation, transferClient, type Plan } from "./v3-client";

export async function routeFixture(options?: Parameters<typeof createTestEngine>[0]) {
  const f = await createTestEngine(options);
  const app = new Hono();
  const broadcastCursor = vi.fn();
  app.route("/v1/sync", createTransferRoutes(f.engine));
  app.onError(
    (error, c) =>
      mapSyncCoordinatorApplicationError(error) ?? c.json({ error: error.message }, 500),
  );
  const request = async (path: string, init?: RequestInit) => app.request(path, init);
  const sockets = socketServiceMock(testSocketSession(author));
  vi.mocked(sockets).broadcastExcept.mockImplementation((_, message) => {
    if (message.type === "cursor_advanced") broadcastCursor(message.cursor);
  });
  const handler = new CoordinatorControlMessageHandler(sockets, createCoordinatorApi(f.engine));
  async function submit(input: Plan, metadata?: string, reuse = false) {
    const requestId = id();
    const parsed = decodeBlockCommit(await uploadFrame(input, requestId, metadata, reuse));
    if (parsed.type === "put_block_commit_result") return parsed.result;
    if (parsed.type !== "put_block_commit") throw new Error("Unrecognized upload frame");
    await handler.enqueue("socket", parsed, (run) => run());
    const response = vi
      .mocked(sockets)
      .sendSocketMessage.mock.calls.map((call) => call[1])
      .find((m) => "requestId" in m && m.requestId === requestId);
    if (response?.type !== "put_block_commit_result")
      throw new Error("Expected a block commit result");
    return response.result;
  }
  const client = { ...transferClient(request, "token"), submit };
  return { ...f, client, request, broadcastCursor, sockets, handler };
}

export function blockMutation(input: Plan) {
  return {
    ...mutation(input),
    op: "upsert" as const,
    contentRef: { rootKind: "block" as const, rootId: input.root.blobId },
  };
}

export function barrier() {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  return {
    started: started.promise,
    resume: resume.resolve,
    wait() {
      started.resolve();
      return resume.promise;
    },
  };
}

export function holdBody(text?: string) {
  const gate = barrier();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await gate.wait();
        if (text) controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { ...gate, body };
}
