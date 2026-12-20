import { createDeferred } from "../../../support/clock/deferred";
import { describe, expect, it, vi } from "bun:test";
import { socketIO } from "../../../../src/host/connection";
import { createToken } from "../../../support/fixtures/sync";
import { testSession } from "../../../support/remote/realtime-session";
import frames from "../../../fixtures/realtime.json";
import { createTestSyncStore } from "../../../support/memory/in-memory-sync-store";
import { testPlatform } from "../../../support/platform";
import { createSyncEngine } from "@synch/sync-runtime/testing";
import {
  SyncRealtimeConnectionError,
  SyncRealtimeError,
} from "../../../../src/transport/realtime/contracts";
import {
  MockWebSocket,
  openRealtimeSession,
  wireRuntime,
  waitForSentMessage,
} from "../../../support/remote/socket";

describe("SyncRealtimeClient connection health", () => {
  it("binds the hostname and deployment record to the endpoint that opened each session", async () => {
    let base = "https://PREVIEW.API.SYNCH.RUN:443/v1";
    const confirmDeployment = vi.fn(async (_base: string, protocol: "v2" | "v3") => protocol);
    const app = testPlatform({ getApiBaseUrl: () => base, confirmDeployment });
    const openSession = vi.fn(async () => testSession());
    const io = socketIO(app, { openSession });
    const token = createToken();
    const opening = io.open(token, 12);
    expect(openSession).toHaveBeenCalledWith(base, token, 12);
    base = "http://localhost:8787/api.synch.run";
    const first = await opening;
    expect(first.hostname).toBe("preview.api.synch.run");
    await first.confirmDeployment("v3");
    expect(confirmDeployment).toHaveBeenCalledWith("https://PREVIEW.API.SYNCH.RUN:443/v1", "v3");
    const second = await io.open(token, 13);
    expect(second.hostname).toBe("localhost");
    await second.confirmDeployment("v2");
    expect(confirmDeployment).toHaveBeenCalledWith(base, "v2");
    base = "invalid";
    expect((await io.open(token, 14)).hostname).toBeUndefined();
  });

  it("rejects an offline deployment lookup if the server changes during the read", async () => {
    let base = "https://example.org";
    const readDeployment = vi.fn(async () => "v2" as const);
    const io = socketIO(testPlatform({ getApiBaseUrl: () => base, readDeployment }), {
      openSession: vi.fn(),
    });
    expect(await io.localDeployment()).toEqual(["example.org", "v2"]);
    const pending = io.localDeployment();
    base = "https://api.synch.run";
    await expect(pending).rejects.toThrow("Sync server changed");
    expect(readDeployment).toHaveBeenLastCalledWith("https://example.org");
  });

  it("stops auto sync on 4406 without retrying or relying on the close reason", async () => {
    vi.useFakeTimers();
    const store = createTestSyncStore();
    const onSyncTerminalStop = vi.fn();
    const { runtime, sockets } = await wireRuntime(store, { onSyncTerminalStop });
    await runtime.startAutoSync();
    sockets[0]!.emit("close", { code: 4406, reason: "" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onSyncTerminalStop).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "update_required",
        error: expect.objectContaining({ code: "update_required" }),
      }),
    );
    expect(sockets).toHaveLength(1);
    await store.close();
  });

  it("keeps negotiated presence on an open connection after detach fails", async () => {
    const { socket, session } = await openRealtimeSession();
    session.setPresenceWatch([]);
    socket.emitMessage({ type: "presence_availability", enabled: true });
    const pending = session.detachLocalVaultFromServer();
    await waitForSentMessage(socket, 2);
    socket.emitMessage({ type: "session_error", code: "detach_failed", message: "retry" });
    await expect(pending).rejects.toMatchObject({ code: "detach_failed" });
    expect(socket.closed).toBe(false);
    session.setPresenceWatch(["entry-1"]);
    expect(socket.sentMessageAt(3)).toMatchObject({
      type: "watch_presence",
      entryIds: ["entry-1"],
    });
    session.stopAutoSync();
  });

  it("renews in place while a request and presence subscription are active", async () => {
    vi.useFakeTimers();
    const token = { vaultId: "vault-1", localVaultId: "local", expiresAt: 100, token: "fresh" };
    const getSyncToken = vi
      .fn(async () => token)
      .mockResolvedValueOnce({ ...token, token: "initial" });
    const onPresenceCleared = vi.fn();
    const { socket, session, states, errors } = await openRealtimeSession({
      getSyncToken,
      reauthenticateAfterMs: 840_000,
      callbacks: { onPresenceCleared },
    });
    const initialStates = [...states];
    await vi.advanceTimersByTimeAsync(839_999);
    expect(socket.sent).toHaveLength(1);
    const pending = session.detachLocalVaultFromServer();
    await waitForSentMessage(socket, 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(getSyncToken).toHaveBeenLastCalledWith({ forceRefresh: true });
    const renewal = socket.sentMessageAt(2);
    expect(renewal).toEqual({
      type: "reauthenticate",
      requestId: expect.any(String),
      token: "fresh",
    });
    socket.emitMessage({
      type: "reauthenticated",
      requestId: renewal.requestId,
      reauthenticateAfterMs: 810_000,
    });
    socket.emitMessage({ type: "presence_cleared", presenceId: "peer" });
    expect(onPresenceCleared).toHaveBeenCalledOnce();
    socket.emitMessage({
      type: "local_vault_detached",
      requestId: socket.sentMessageAt(1).requestId,
    });
    await expect(pending).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(810_000);
    expect(socket.sentMessageAt(3).type).toBe("reauthenticate");
    expect(socket.closed).toBe(false);
    expect(states).toEqual(initialStates);
    expect(errors).toEqual([]);
    session.stopAutoSync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries renewal without sending another replica's credentials or a late token after close", async () => {
    vi.useFakeTimers();
    const token = { vaultId: "vault-1", localVaultId: "local", expiresAt: 100, token: "fresh" };
    let release!: (value: typeof token) => void;
    const getSyncToken = vi
      .fn(async () => token)
      .mockResolvedValueOnce(token)
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ ...token, localVaultId: "other" })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
    const { socket, session, errors } = await openRealtimeSession({
      getSyncToken,
      reauthenticateAfterMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(getSyncToken).toHaveBeenCalledTimes(4);
    expect(socket.closed).toBe(false);
    session.stopAutoSync();
    release(token);
    await vi.advanceTimersByTimeAsync(5000);
    expect(socket.sent).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a stalled token request that resolves after the retry succeeded", async () => {
    vi.useFakeTimers();
    const token = { vaultId: "vault-1", localVaultId: "local", expiresAt: 100, token: "fresh" };
    let release!: (value: typeof token) => void;
    const getSyncToken = vi
      .fn(async () => token)
      .mockResolvedValueOnce(token)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
    const { socket, session } = await openRealtimeSession({
      getSyncToken,
      reauthenticateAfterMs: 5000,
      clientOptions: { requestTimeoutMs: 100 },
    });
    await vi.advanceTimersByTimeAsync(10_100);
    const renewal = socket.sentMessageAt(1);
    expect(renewal).toMatchObject({ type: "reauthenticate", token: "fresh" });
    socket.emitMessage({
      type: "reauthenticated",
      requestId: renewal.requestId,
      reauthenticateAfterMs: 840_000,
    });
    release({ ...token, token: "stale" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(socket.sent).toHaveLength(2);
    expect(socket.closed).toBe(false);
    session.stopAutoSync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the negotiated URL, protocols and stored cursor and aborts a pending hello", async () => {
    const socket = new MockWebSocket();
    const created = createDeferred();
    const create = vi.fn(() => {
      created.resolve();
      return socket;
    });
    const store = createTestSyncStore();
    await store.setCursor(frames.hello.lastKnownCursor);
    const runtime = createSyncEngine(
      testPlatform({
        createWebSocket: create,
        getApiBaseUrl: () => frames.apiBaseUrl,
        getSyncToken: async () => ({
          vaultId: frames.vaultId,
          token: frames.token,
          expiresAt: 100,
          localVaultId: "local",
        }),
      }),
    );
    await runtime.attachVault(store, "vault-1");
    const opening = runtime.startAutoSync();
    await created.promise;
    expect(create).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledWith(frames.url, frames.protocols);
    socket.emit("open", undefined);
    await waitForSentMessage(socket, 0);
    expect(socket.sentMessageAt(0)).toEqual(frames.hello);
    runtime.stopAutoSync();
    await opening;
    expect(socket.closed).toBe(true);
    await runtime.dispose();
    await store.close();
  });

  it("settles a reply delivered synchronously by send and cancels its deadline", async () => {
    vi.useFakeTimers();
    const { socket, session } = await openRealtimeSession();
    const send = socket.send.bind(socket);
    socket.send = (data) => {
      send(data);
      socket.emitMessage({
        type: "local_vault_detached",
        requestId: socket.sentMessageAt(1).requestId,
      });
    };
    await expect(session.detachLocalVaultFromServer()).resolves.toBeUndefined();
    expect(socket.sentMessageAt(1)).toMatchObject({ type: "detach_local_vault" });
    expect(vi.getTimerCount()).toBe(0);
    session.stopAutoSync();
  });

  it("allows a push callback to close the session while a request is being sent", async () => {
    vi.useFakeTimers();
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      callbacks: { onPresenceCleared: () => session.stopAutoSync() },
    });
    socket.send = () => socket.emitMessage({ type: "presence_cleared", presenceId: "peer" });
    await expect(session.detachLocalVaultFromServer()).rejects.toBeInstanceOf(
      SyncRealtimeConnectionError,
    );
    expect(vi.getTimerCount()).toBe(0);
    session.notifyLocalChange();
    expect(session.hasInFlightSyncWork()).toBe(false);
  });

  it.each(["connecting", "open"] as const)(
    "preserves a replacement close before hello while %s",
    async (phase) => {
      const socket = new MockWebSocket();
      const { errors, states } = await openRealtimeSession({
        socket,
        closeBeforeHello: { phase, code: 4409, reason: "replaced" },
      });
      expect(errors[0]).toMatchObject({ code: "local_vault_replaced" });
      expect(states).not.toContain("live");
      expect(socket.sent).toEqual([]);
    },
  );

  it("keeps the server close code when a session error interrupts a heartbeat", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      callbacks: { onError },
    });
    await vi.advanceTimersByTimeAsync(10);
    const pending = session.detachLocalVaultFromServer();
    await waitForSentMessage(socket, 2);
    socket.emitMessage({
      type: "session_error",
      code: "local_vault_replaced",
      message: "replaced",
    });
    await expect(pending).rejects.toMatchObject({ code: "local_vault_replaced" });
    socket.emit("close", { code: 4409, reason: "replaced" });
    expect(onError).toHaveBeenCalledOnce();
    session.stopAutoSync();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores non-text frames and detaches listeners on close", async () => {
    const onError = vi.fn();
    const store = createTestSyncStore();
    const { runtime, sockets } = await wireRuntime(store, { onSyncError: onError });
    await runtime.startAutoSync();
    const socket = sockets[0]!;
    socket.emit("message", { data: new Uint8Array([1]) });
    expect(onError).toHaveBeenCalledOnce();
    socket.emitMessage(frames.push);
    await waitForSentMessage(socket, 1);
    expect(socket.sentMessageAt(1).type).toBe("list_entry_states");
    runtime.stopAutoSync();
    socket.emitMessage(frames.push);
    socket.emit("message", { data: new Uint8Array([1]) });
    expect(onError).toHaveBeenCalledOnce();
    expect(socket.sent).toHaveLength(2);
    await store.close();
  });

  it("rejects pending requests and closes the session when a request times out", async () => {
    vi.useFakeTimers();

    const errors: Error[] = [];
    const { socket, session } = await openRealtimeSession({
      clientOptions: { requestTimeoutMs: 100 },
      callbacks: {
        onError(error) {
          errors.push(error);
        },
      },
    });

    const pending = session.detachLocalVaultFromServer();
    await Promise.all([
      expect(pending).rejects.toBeInstanceOf(SyncRealtimeConnectionError),
      vi.advanceTimersByTimeAsync(100),
    ]);
    expect(errors).toEqual([]);
    expect(socket.closed).toBe(true);
  });

  it("closes the session when a websocket send fails", async () => {
    const errors: Error[] = [];
    const { socket, session } = await openRealtimeSession({
      callbacks: {
        onError(error) {
          errors.push(error);
        },
      },
    });

    socket.failNextSend = true;
    const pending = session.detachLocalVaultFromServer();

    await expect(pending).rejects.toThrow("send failed");
    expect(errors).toEqual([]);
    expect(socket.closed).toBe(true);
  });

  it("reports a session error during hello once and retries the connection", async () => {
    vi.useFakeTimers();
    const store = createTestSyncStore();
    const errors = vi.fn();
    const sockets: MockWebSocket[] = [];
    const runtime = createSyncEngine(
      testPlatform({
        onSyncError: errors,
        createWebSocket() {
          const socket = new MockWebSocket();
          sockets.push(socket);
          socket.onSend = (frame) => {
            if (frame.type === "hello")
              socket.emitMessage({
                type: "session_error",
                code: "hello_failed",
                message: "try again",
              });
          };
          queueMicrotask(() => socket.emit("open", undefined));
          return socket;
        },
      }),
    );
    try {
      await runtime.attachVault(store, "vault-1");
      await runtime.startAutoSync();
      expect(errors).toHaveBeenCalledOnce();
      expect(errors.mock.calls[0]![0]).toMatchObject({ code: "hello_failed" });
      await vi.advanceTimersByTimeAsync(3200);
      expect(sockets.length).toBeGreaterThan(1);
      expect(errors).toHaveBeenCalledTimes(sockets.length);
    } finally {
      await runtime.dispose();
      await store.close();
    }
  });

  it("reports local vault replacement from the websocket close code", async () => {
    const errors: Error[] = [];
    const { socket, session } = await openRealtimeSession({
      callbacks: {
        onError(error) {
          errors.push(error);
          if (errors.length === 1) session.setStorageStatusWatching(true);
        },
      },
    });

    const pending = session.detachLocalVaultFromServer();
    await waitForSentMessage(socket, 1);
    socket.emit("close", { code: 4409, reason: "superseded by newer connection" });

    await expect(pending).rejects.toMatchObject({
      code: "local_vault_replaced",
      message: "superseded by newer connection",
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SyncRealtimeError);
    expect(errors[0]).toMatchObject({
      code: "local_vault_replaced",
      message: "superseded by newer connection",
    });
  });

  it("sends identical frames for Cloudflare auto-response across heartbeat ticks", async () => {
    vi.useFakeTimers();

    const errors: Error[] = [];
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 1_000, heartbeatTimeoutMs: 250 },
      callbacks: {
        onError(error) {
          errors.push(error);
        },
      },
    });

    for (const index of [1, 2]) {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(socket.sent[index]).toBe(frames.heartbeat);
      socket.emit("message", { data: frames.heartbeatAck });
    }
    await vi.advanceTimersByTimeAsync(250);

    expect(errors).toEqual([]);
    expect(socket.closed).toBe(false);

    // Leave the next heartbeat unanswered to exercise the host deadline.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(socket.closed).toBe(true);
    expect(errors).toEqual([]);
    session.stopAutoSync();
  });
});
