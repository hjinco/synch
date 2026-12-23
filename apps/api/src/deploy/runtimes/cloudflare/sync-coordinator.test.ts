import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envelope } from "../../../../test/helpers/metadata-envelope";

const runtimeMocks = vi.hoisted(() => ({
  createCoordinatorRuntime: vi.fn(),
}));

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    protected ctx: DurableObjectState;

    constructor(ctx: DurableObjectState) {
      this.ctx = ctx;
    }
  },
}));

vi.mock("./coordinator", () => runtimeMocks);

import { SyncCoordinatorApplicationError, VaultAccessError } from "../../../server/engine";
import type { CommitMutationsMessage } from "../../../server/modules/sync";
import type { SocketSession } from "../../../server/engine";
import { CloudflareSyncCoordinator } from "./sync-coordinator";

class SyncCoordinator extends CloudflareSyncCoordinator {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, vi.fn());
  }
}

const request: CommitMutationsMessage = {
  type: "commit_mutations",
  requestId: "delete",
  mutations: [
    {
      entryId: crypto.randomUUID(),
      mutationId: crypto.randomUUID(),
      op: "delete",
      baseRevision: 1,
      contentRef: null,
      encryptedMetadata: envelope("deleted"),
    },
  ],
};

describe("SyncCoordinator error boundaries", () => {
  let runtime: ReturnType<typeof createRuntime>;
  let coordinator: SyncCoordinator;
  let consoleError: ReturnType<typeof vi.spyOn>;
  let consoleWarn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
    runtime = createRuntime();
    runtimeMocks.createCoordinatorRuntime.mockReturnValue(runtime);
    coordinator = new SyncCoordinator(testDurableObjectState(), {} as Env);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("returns a generic 500 response when coordinator readiness fails", async () => {
    const error = new Error("storage migration failed");
    runtime.ready = Promise.reject(error);
    runtimeMocks.createCoordinatorRuntime.mockReturnValue(runtime);
    coordinator = new SyncCoordinator(testDurableObjectState(), {} as Env);

    const response = await coordinator.fetch(
      new Request("https://internal/internal/v1/vaults/vault-1/sync-state"),
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "internal_error",
      message: "unexpected server error",
    });
    expect(runtime.app.fetch).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it("catches readiness failures in RPC methods and rethrows the original error", async () => {
    const error = new Error("storage migration failed");
    runtime.ready = Promise.reject(error);
    runtimeMocks.createCoordinatorRuntime.mockReturnValue(runtime);
    coordinator = new SyncCoordinator(testDurableObjectState(), {} as Env);

    await expect(coordinator.commitMutations({} as SocketSession, request)).rejects.toBe(error);

    expect(runtime.services.commitMutations).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it.each([
    new VaultAccessError(503, "sync_paused", "vault paused"),
    new VaultAccessError(403, "vault_access_denied", "access revoked"),
  ])("preserves $code when access changes during a commit", async (error) => {
    runtime.services.commitMutations.mockRejectedValueOnce(error);
    await expect(coordinator.commitMutations({} as SocketSession, request)).rejects.toMatchObject({
      status: error.status,
      cause: { code: error.code },
    });
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("keeps application RPC error mapping while logging and rethrowing unknown errors", async () => {
    const applicationError = new SyncCoordinatorApplicationError("not_found");
    runtime.services.commitMutations.mockRejectedValueOnce(applicationError);

    await expect(coordinator.commitMutations({} as SocketSession, request)).rejects.toMatchObject({
      status: 404,
    });
    expect(consoleError).not.toHaveBeenCalled();

    const internalError = new Error("sqlite unavailable");
    runtime.services.commitMutations.mockRejectedValueOnce(internalError);

    await expect(coordinator.commitMutations({} as SocketSession, request)).rejects.toBe(
      internalError,
    );
    expect(consoleError).toHaveBeenCalled();
  });

  it("reports websocket handler failures as internal session errors", async () => {
    runtime.socketMessageHandler.handle.mockRejectedValueOnce(
      new Error("unexpected handler failure"),
    );

    await coordinator.webSocketMessage(
      {} as WebSocket,
      JSON.stringify({ type: "heartbeat", requestId: "request-1" }),
    );

    expect(runtime.socketGateway.sendSocketMessage).toHaveBeenCalledWith("connection-1", {
      type: "session_error",
      code: "internal_error",
      message: "unexpected server error",
    });
    expect(consoleError).toHaveBeenCalled();
  });

  it("reports websocket readiness failures as internal session errors", async () => {
    runtime.ready = Promise.reject(new Error("storage migration failed"));
    runtimeMocks.createCoordinatorRuntime.mockReturnValue(runtime);
    coordinator = new SyncCoordinator(testDurableObjectState(), {} as Env);

    await coordinator.webSocketMessage(
      {} as WebSocket,
      JSON.stringify({ type: "heartbeat", requestId: "request-1" }),
    );

    expect(runtime.socketGateway.sendSocketMessage).toHaveBeenCalledWith(
      "connection-1",
      expect.objectContaining({
        type: "session_error",
        code: "internal_error",
      }),
    );
    expect(runtime.socketMessageHandler.handle).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it("preserves invalid_json for malformed websocket payloads", async () => {
    await coordinator.webSocketMessage({} as WebSocket, "{");

    expect(runtime.socketGateway.sendSocketMessage).toHaveBeenCalledWith("connection-1", {
      type: "session_error",
      code: "invalid_json",
      message: "websocket message must be valid json",
    });
    expect(runtime.socketMessageHandler.handle).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it.each([1000, 1001, 1005, 4406, 4409])("silently cleans up expected close %i", async (code) => {
    await coordinator.webSocketClose({} as WebSocket, code, "", true);

    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(runtime.socketMessageHandler.handleDisconnect).toHaveBeenCalledWith("connection-1");
    expect(runtime.services.handleSocketClose).toHaveBeenCalledOnce();
  });

  it.each([
    { code: 1006, wasClean: false },
    { code: 1000, wasClean: false },
    { code: 1011, wasClean: true },
  ])(
    "warns on unexpected close $code (clean: $wasClean) without the reason",
    async ({ code, wasClean }) => {
      await coordinator.webSocketClose({} as WebSocket, code, "private peer text", wasClean);

      expect(consoleWarn).toHaveBeenCalledExactlyOnceWith({
        message: "Unexpected sync WebSocket termination",
        objectId: "durable-object-1",
        connectionId: "connection-1",
        event: "webSocketClose",
        code,
        wasClean,
      });
      expect(runtime.services.handleSocketClose).toHaveBeenCalledOnce();
    },
  );

  it("logs the socket error type without the error payload", async () => {
    await coordinator.webSocketError({} as WebSocket, new TypeError("private error text"));

    expect(consoleWarn).toHaveBeenCalledExactlyOnceWith({
      message: "Unexpected sync WebSocket termination",
      objectId: "durable-object-1",
      connectionId: "connection-1",
      event: "webSocketError",
      errorType: "TypeError",
    });
    expect(runtime.services.handleSocketClose).toHaveBeenCalledOnce();
  });

  it("does not reject when websocket termination cleanup fails", async () => {
    runtime.services.handleSocketClose.mockRejectedValueOnce(
      new Error("health flush scheduling failed"),
    );

    await expect(
      coordinator.webSocketClose({} as WebSocket, 1000, "", true),
    ).resolves.toBeUndefined();
    await expect(
      coordinator.webSocketError({} as WebSocket, new Error("socket failure")),
    ).resolves.toBeUndefined();

    expect(runtime.socketMessageHandler.handleDisconnect).toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });

  it("does not reject when websocket termination readiness fails", async () => {
    runtime.ready = Promise.reject(new Error("storage migration failed"));
    runtimeMocks.createCoordinatorRuntime.mockReturnValue(runtime);
    coordinator = new SyncCoordinator(testDurableObjectState(), {} as Env);

    await expect(
      coordinator.webSocketError({} as WebSocket, new Error("socket failure")),
    ).resolves.toBeUndefined();

    expect(runtime.services.handleSocketClose).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalled();
  });
});

function createRuntime() {
  return {
    app: {
      fetch: vi.fn(async () => new Response("ok")),
    },
    services: {
      commitMutations: vi.fn(async () => ({})),
      handleSocketClose: vi.fn(async () => {}),
    },
    socketMessageHandler: {
      handle: vi.fn(async () => {}),
      handleDisconnect: vi.fn(),
    },
    socketGateway: {
      connectionIdFor: vi.fn(() => "connection-1"),
      sendSocketMessage: vi.fn(() => true),
    },
    ready: Promise.resolve(),
  };
}

function testDurableObjectState(): DurableObjectState {
  return {
    id: {
      toString: () => "durable-object-1",
    },
  } as unknown as DurableObjectState;
}
