import { describe, expect, it, vi } from "vitest";
import frames from "../../../../fixtures/realtime.json";
import { SyncRealtimeClient } from "../client";
import { SyncRealtimeConnectionError, SyncRealtimeError } from "../../../realtime-contracts";
import {
  createMutation,
  MockWebSocket,
  openRealtimeSession,
  realtimeCallbacks,
  replyToRequest,
  waitForSentMessage,
} from "./helpers";

describe("SyncRealtimeClient connection health", () => {
  it("settles a reply delivered synchronously by send and cancels its deadline", async () => {
    vi.useFakeTimers();
    const { socket, session } = await openRealtimeSession();
    const send = socket.send.bind(socket);
    socket.send = data => {
      send(data);
      socket.emitMessage({ type: "local_vault_detached", requestId: socket.sentMessageAt(1).requestId });
    };
    await expect(session.detachLocalVault()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    session.close();
  });

  it("allows a push callback to close the session while a request is being sent", async () => {
    vi.useFakeTimers();
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      callbacks: { onCursorAdvanced: () => session.close() },
    });
    socket.send = () => socket.emitMessage(frames.push);
    await expect(session.detachLocalVault()).rejects.toBeInstanceOf(SyncRealtimeConnectionError);
    expect(vi.getTimerCount()).toBe(0);
    await expect(session.detachLocalVault()).rejects.toThrow("not connected");
  });

  it("rejects all pending work and detaches on a mismatched heartbeat reply", async () => {
    vi.useFakeTimers();
    const onError = vi.fn();
    const onClose = vi.fn();
    const { socket, session } = await openRealtimeSession({
      clientOptions: { heartbeatIntervalMs: 10 },
      callbacks: { onError, onClose },
    });
    const pending = session.detachLocalVault();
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
    const failed = expect(session.detachLocalVault()).rejects.toMatchObject({ code: "local_vault_replaced" });
    socket.emitMessage({ type: "session_error", code: "local_vault_replaced", message: "replaced" });
    await failed;
    socket.emit("close", { code: 4409, reason: "replaced" });
    expect(onClose).toHaveBeenCalledExactlyOnceWith({ code: 4409, reason: "replaced" });
    expect(onError).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a policy push delivered immediately after hello", async () => {
    const { session } = await openRealtimeSession({
      afterHello: socket => socket.emitMessage({
        type: "policy_updated",
        policy: { storageLimitBytes: 60, maxFileSizeBytes: 20 },
        storageStatus: { storageUsedBytes: 10, storageLimitBytes: 50 },
      }),
    });
    expect(session.storageUsedBytes).toBe(10);
    expect(session.storageLimitBytes).toBe(60);
    expect(session.maxFileSizeBytes).toBe(20);
    session.close();
  });

  it("rejects malformed policy pushes without replacing the current limits", async () => {
    const onError = vi.fn();
    const { socket, session } = await openRealtimeSession({ callbacks: { onError } });
    socket.emitMessage({
      type: "policy_updated", policy: { storageLimitBytes: 1 },
      storageStatus: { storageUsedBytes: 0 },
    });
    socket.emitMessage({ type: "storage_status_updated", storageStatus: { storageUsedBytes: 42 } });
    expect(onError).toHaveBeenCalledOnce();
    expect(session.storageUsedBytes).toBe(42);
    expect(session.storageLimitBytes).toBe(100_000_000);
    session.close();
  });

  it.each([1013, 4403])("reports repair pauses over websocket (%i)", async (code) => {
    const onError = vi.fn();
    const { socket, session } = await openRealtimeSession({ callbacks: { onError } });
    socket.emit("close", { code, reason: "sync paused for vault repair" });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: "sync_paused" }));
    session.close();
  });

  it("ignores non-text frames and detaches listeners on close", async () => {
    const onError = vi.fn();
    const onCursorAdvanced = vi.fn();
    const { socket, session } = await openRealtimeSession({ callbacks: { onError, onCursorAdvanced } });
    socket.emit("message", { data: new Uint8Array([1]) });
    expect(onError).toHaveBeenCalledOnce();
    socket.emitMessage(frames.push);
    expect(onCursorAdvanced).toHaveBeenCalledWith(frames.push.cursor);
    session.close();
    socket.emitMessage(frames.push);
    expect(onCursorAdvanced).toHaveBeenCalledOnce();
  });

  it("exposes the server storage and file size policy from hello acknowledgement", async () => {
    const { session } = await openRealtimeSession();

    expect(session.maxFileSizeBytes).toBe(3_000_000);
    expect(session.storageUsedBytes).toBe(24_300_000);
    expect(session.storageLimitBytes).toBe(100_000_000);
    session.close();
  });

  it("rejects the handshake and closes the socket when hello_ack omits the policy", async () => {
    const socket = new MockWebSocket();
    const close = vi.spyOn(socket, "close");

    await expect(openRealtimeSession({ socket, helloPolicy: "omitted" })).rejects.toThrow(/policy/i);
    expect(close).toHaveBeenCalledOnce();
  });

  it("uses the fresh policy storage limit when the stored status is stale", async () => {
    const { session } = await openRealtimeSession({
      helloPolicy: { storageLimitBytes: 1_000_000_000, maxFileSizeBytes: 3_000_000 },
      helloStorageStatus: { storageUsedBytes: 24_300_000, storageLimitBytes: 50_000_000 },
    });

    expect(session.storageUsedBytes).toBe(24_300_000);
    expect(session.storageLimitBytes).toBe(1_000_000_000);
    session.close();
  });

  it("updates the active session policy from realtime policy updates", async () => {
    const policies: unknown[] = [];
    const storageStatuses: unknown[] = [];
    const { socket, session } = await openRealtimeSession({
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

    expect(session.maxFileSizeBytes).toBe(5_000_000);
    expect(session.storageUsedBytes).toBe(25_000_000);
    expect(session.storageLimitBytes).toBe(1_000_000_000);
    expect(policies).toEqual([{ storageLimitBytes: 1_000_000_000, maxFileSizeBytes: 5_000_000 }]);
    expect(storageStatuses).toEqual([{ storageUsedBytes: 25_000_000, storageLimitBytes: 1_000_000_000 }]);
    session.close();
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

    const commitPromise = session.commitMutation(createMutation());
    const commitExpectation = expect(commitPromise).rejects.toBeInstanceOf(SyncRealtimeConnectionError);
    await vi.advanceTimersByTimeAsync(100);

    await commitExpectation;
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
    const commitPromise = session.commitMutation(createMutation());

    await expect(commitPromise).rejects.toThrow("send failed");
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

    const commitPromise = session.commitMutation(createMutation());
    socket.emit("close", { code: 4409, reason: "superseded by newer connection" });

    await expect(commitPromise).rejects.toMatchObject({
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
    session.close();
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

    const detachPromise = session.detachLocalVault();
    await replyToRequest(socket, { type: "local_vault_detached" }, { type: "detach_local_vault" });

    await expect(detachPromise).resolves.toBeUndefined();
    session.close();
  });
});
