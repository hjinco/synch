import { describe, expect, it, vi } from "vitest";
import frames from "../../../../fixtures/realtime.json";
import { SyncRealtimeClient } from "../client";
import { SyncRealtimeConnectionError, SyncRealtimeError } from "../../../realtime-contracts";
import {
  MockWebSocket,
  openRealtimeSession,
  realtimeCallbacks,
  replyToRequest,
  waitForSentMessage,
} from "./helpers";

describe("SyncRealtimeClient connection health", () => {
  it("uses the negotiated URL, protocols and stored cursor and aborts a pending hello", async () => {
    const socket = new MockWebSocket();
    const create = vi.fn(() => socket);
    const controller = new AbortController();
    const opening = new SyncRealtimeClient({ create }).openSession(
      frames.apiBaseUrl,
      { vaultId: frames.vaultId, token: frames.token, expiresAt: 100, localVaultId: "local" },
      frames.hello.lastKnownCursor, realtimeCallbacks(), controller.signal,
    );
    expect(create).toHaveBeenCalledWith(frames.url, frames.protocols);
    socket.emit("open", undefined);
    await waitForSentMessage(socket, 0);
    expect(socket.sentMessageAt(0)).toEqual(frames.hello);
    controller.abort();
    await expect(opening).rejects.toBeInstanceOf(SyncRealtimeConnectionError);
  });

  it("settles a reply delivered synchronously by send and cancels its deadline", async () => {
    vi.useFakeTimers();
    const { socket, session } = await openRealtimeSession();
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      socket.emitMessage({ type: "local_vault_detached", requestId: socket.sentMessageAt(1).requestId });
    };
    await expect(session.detachLocalVaultFromServer()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    session.stopAutoSync();
  });

  it("allows a push callback to close the session while a request is being sent", async () => {
    vi.useFakeTimers();
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      callbacks: { onCursorAdvanced: () => session.stopAutoSync() },
    });
    socket.send = () => socket.emitMessage(frames.push);
    await expect(session.detachLocalVaultFromServer()).rejects.toBeInstanceOf(SyncRealtimeConnectionError);
    expect(vi.getTimerCount()).toBe(0);
    expect(session.active()).toBe(false);
  });

  it("rejects all pending work and detaches on a mismatched heartbeat reply", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const onClose = vi.fn();
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      callbacks: { onError, onClose },
    });
    const pending = session.detachLocalVaultFromServer();
    await vi.advanceTimersByTimeAsync(10);
    socket.emitMessage({ type: "local_vault_detached", requestId: "heartbeat" });
    await expect(pending).rejects.toBeInstanceOf(SyncRealtimeConnectionError);
    expect(onError).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("observes a close between the open event and sending hello", async () => {
    const socket = new MockWebSocket();
    const client = new SyncRealtimeClient({ create: () => socket });
    const opening = client.openSession(
      frames.apiBaseUrl,
      { vaultId: frames.vaultId, token: frames.token, expiresAt: 100, localVaultId: "local" },
      0,
      realtimeCallbacks({ onError: vi.fn() }),
    );
    socket.emit("open", undefined);
    socket.emit("close", { code: 4409, reason: "replaced" });
    await expect(opening).rejects.toMatchObject({ code: "local_vault_replaced" });
    expect(socket.sent).toEqual([]);
  });

  it("does not start heartbeat when the socket closes immediately after hello", async () => {
    vi.useFakeTimers();
    await expect(openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      afterHello: socket => socket.emit("close", { code: 1000, reason: "" }),
    })).rejects.toBeInstanceOf(SyncRealtimeConnectionError);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the server close code when a session error interrupts a heartbeat", async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const onError = vi.fn();
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      callbacks: { onClose, onError },
    });
    await vi.advanceTimersByTimeAsync(10);
    const failed = expect(session.detachLocalVaultFromServer()).rejects.toMatchObject({ code: "local_vault_replaced" });
    await waitForSentMessage(socket, 2);
    socket.emitMessage({ type: "session_error", code: "local_vault_replaced", message: "replaced" });
    await failed;
    socket.emit("close", { code: 4409, reason: "replaced" });
    expect(onClose).toHaveBeenCalledExactlyOnceWith({ code: 4409, reason: "replaced" });
    expect(onError).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a policy push delivered immediately after hello", async () => {
    const { session, storage } = await openRealtimeSession({
      afterHello: socket => socket.emitMessage({
        type: "policy_updated",
        policy: { storageLimitBytes: 60, maxFileSizeBytes: 20 },
        storageStatus: { storageUsedBytes: 10, storageLimitBytes: 50 },
      }),
    });
    expect(storage()).toEqual({ storageUsedBytes: 10, storageLimitBytes: 60 });
    session.stopAutoSync();
  });

  it("rejects malformed policy pushes without replacing the current limits", async () => {
    const onError = vi.fn();
    const { socket, session, storage } = await openRealtimeSession({ callbacks: { onError } });
    socket.emitMessage({
      type: "policy_updated", policy: { storageLimitBytes: 1 },
      storageStatus: { storageUsedBytes: 0 },
    });
    socket.emitMessage({ type: "storage_status_updated", storageStatus: { storageUsedBytes: 42 } });
    expect(onError).toHaveBeenCalledOnce();
    expect(storage()).toEqual({ storageUsedBytes: 42, storageLimitBytes: 100000000 });
    session.stopAutoSync();
  });

  it.each([1013, 4403])("reports repair pauses over websocket (%i)", async (code) => {
    const onError = vi.fn();
    const { socket, session } = await openRealtimeSession({ callbacks: { onError } });
    socket.emit("close", { code, reason: "sync paused for vault repair" });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "sync_paused" }));
    session.stopAutoSync();
  });

  it("ignores non-text frames and detaches listeners on close", async () => {
    const onError = vi.fn();
    const onCursorAdvanced = vi.fn();
    const { socket, session } = await openRealtimeSession({ callbacks: { onError, onCursorAdvanced } });
    socket.emit("message", { data: new Uint8Array([1]) });
    expect(onError).toHaveBeenCalledOnce();
    socket.emitMessage(frames.push);
    expect(onCursorAdvanced).toHaveBeenCalledWith(frames.push.cursor);
    session.stopAutoSync();
    socket.emitMessage(frames.push);
    expect(onCursorAdvanced).toHaveBeenCalledOnce();
  });

  it("uses the server storage policy from hello acknowledgement", async () => {
    const { session, storage } = await openRealtimeSession();

    expect(storage()).toEqual({ storageUsedBytes: 24300000, storageLimitBytes: 100000000 });
    session.stopAutoSync();
  });

  it("rejects the handshake and closes the socket when hello_ack omits the policy", async () => {
    const socket = new MockWebSocket();
    const close = vi.spyOn(socket, "close");

    await expect(openRealtimeSession({ socket, helloPolicy: "omitted" })).rejects.toThrow(/policy/i);
    expect(close).toHaveBeenCalledOnce();
  });

  it("updates the active session policy from realtime policy updates", async () => {
    const policies: unknown[] = [];
    const storageStatuses: unknown[] = [];
    const { socket, session, storage } = await openRealtimeSession({
      callbacks: {
        onPolicyUpdated(policy, storageStatus) {
          policies.push(policy);
          storageStatuses.push(storageStatus);
        },
      },
    });

    socket.emitMessage({
      type: "policy_updated",
      policy: { storageLimitBytes: 1_000_000_000, maxFileSizeBytes: 5_000_000 },
      storageStatus: { storageUsedBytes: 25_000_000, storageLimitBytes: 50_000_000 },
    });

    expect(storage()).toEqual({ storageUsedBytes: 25000000, storageLimitBytes: 1000000000 });
    expect(policies).toEqual([{ storageLimitBytes: 1_000_000_000, maxFileSizeBytes: 5_000_000 }]);
    expect(storageStatuses).toEqual([{ storageUsedBytes: 25_000_000, storageLimitBytes: 1_000_000_000 }]);
    session.stopAutoSync();
  });

  it("rejects pending requests and closes the session when a request times out", async () => {
    vi.useFakeTimers();

    const errors: Error[] = [];
    const onClose = vi.fn();
    const { session } = await openRealtimeSession({
      clientOptions: { requestTimeoutMs: 100 },
      callbacks: {
        onClose,
        onError(error) {
          errors.push(error);
        },
      },
    });

    const pending = session.detachLocalVaultFromServer();
    const failure = expect(pending).rejects.toBeInstanceOf(SyncRealtimeConnectionError);
    await vi.advanceTimersByTimeAsync(100);

    await failure;
    expect(errors).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes the session when a websocket send fails", async () => {
    const errors: Error[] = [];
    const onClose = vi.fn();
    const { socket, session } = await openRealtimeSession({
      callbacks: {
        onClose,
        onError(error) {
          errors.push(error);
        },
      },
    });

    socket.failNextSend = true;
    const pending = session.detachLocalVaultFromServer();

    await expect(pending).rejects.toThrow("send failed");
    expect(errors).toEqual([]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reports local vault replacement from the websocket close code", async () => {
    const errors: Error[] = [];
    const onClose = vi.fn();
    const { socket, session } = await openRealtimeSession({
      callbacks: {
        onClose,
        onError(error) {
          errors.push(error);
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
    expect(onClose).toHaveBeenCalledWith({ code: 4409, reason: "superseded by newer connection" });
  });

  it("uses heartbeat messages to detect a stale websocket", async () => {
    vi.useFakeTimers();

    const errors: Error[] = [];
    const onClose = vi.fn();
    const { socket } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 1_000, heartbeatTimeoutMs: 250 },
      callbacks: {
        onClose,
        onError(error) {
          errors.push(error);
        },
      },
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await waitForSentMessage(socket, 1);
    expect(socket.sentMessageAt(1)).toMatchObject({ type: "heartbeat" });

    await vi.advanceTimersByTimeAsync(250);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(SyncRealtimeConnectionError);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("sends identical frames for Cloudflare auto-response across heartbeat ticks", async () => {
    vi.useFakeTimers();

    const onClose = vi.fn();
    const errors: Error[] = [];
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 1_000, heartbeatTimeoutMs: 250 },
      callbacks: {
        onClose,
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
    expect(onClose).not.toHaveBeenCalled();
    session.stopAutoSync();
  });

  it("does not replace an outstanding heartbeat or extend its deadline", async () => {
    vi.useFakeTimers();
    const onClose = vi.fn();
    const { socket } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 100, heartbeatTimeoutMs: 250 },
      callbacks: { onClose, onError: vi.fn() },
    });

    await vi.advanceTimersByTimeAsync(349);
    expect(socket.sent).toHaveLength(2); // hello and one heartbeat
    expect(onClose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("detaches the local vault over the realtime control channel", async () => {
    const { socket, session } = await openRealtimeSession();

    const detachPromise = session.detachLocalVaultFromServer();
    await replyToRequest(socket, { type: "local_vault_detached" }, { type: "detach_local_vault" });

    await expect(detachPromise).resolves.toBeUndefined();
    session.stopAutoSync();
  });
});
