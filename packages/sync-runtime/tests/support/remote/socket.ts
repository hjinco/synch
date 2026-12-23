import { createTestSyncStore } from "../memory/in-memory-sync-store";
import { testPlatform, testSessionRuntime } from "../platform";
import { createSyncEngine } from "@synch/sync-runtime/testing";
import type { SyncStore } from "@synch/sync-runtime/store";
import { expect, onTestFinished } from "bun:test";
import { SyncRealtimeClient } from "../../../src/transport/realtime/client";
import type { SyncRealtimeCallbacks } from "./session-contracts";
import type {
  SyncRealtimeClientOptions,
  SyncSocket,
  SyncSocketEvents,
} from "../../../src/transport/realtime/protocol";

export async function openRealtimeSession(
  input: {
    socket?: MockWebSocket;
    reauthenticateAfterMs?: number;
    getSyncToken?: ReturnType<typeof testPlatform>["getSyncToken"];
    callbacks?: Partial<SyncRealtimeCallbacks>;
    closeBeforeHello?: { phase: "connecting" | "open"; code: number; reason: string };
    clientOptions?: Partial<SyncRealtimeClientOptions>;
    afterHello?: (socket: MockWebSocket) => void;
  } = {},
) {
  const socket = input.socket ?? new MockWebSocket();
  const store = createTestSyncStore();
  const errors: unknown[] = [];
  const states: string[] = [];
  const app = testPlatform({
    ...(input.getSyncToken && { getSyncToken: input.getSyncToken }),
    onSyncError(error) {
      errors.push(error);
      input.callbacks?.onError?.(error as Error);
    },
    onPresenceUpdated: input.callbacks?.onPresenceUpdated,
    onPresenceCleared: input.callbacks?.onPresenceCleared,
    onPresenceAvailabilityChanged: input.callbacks?.onPresenceAvailabilityChanged,
    setStorageStatus(value) {
      if (value) input.callbacks?.onStorageStatusUpdated?.(value);
    },
  });
  app.diagnostics.record = (event) => {
    if (event.type === "connection_state_changed") states.push(event.state);
  };
  const client = new SyncRealtimeClient(
    {
      create() {
        queueMicrotask(() => {
          const close = input.closeBeforeHello;
          if (close?.phase !== "connecting") socket.emit("open", undefined);
          if (close) socket.emit("close", { code: close.code, reason: close.reason });
        });
        return socket;
      },
    },
    { heartbeatIntervalMs: 0, ...input.clientOptions },
  );
  const session = testSessionRuntime({}, app, client);
  await session.attachVault(store, "vault-1");
  onTestFinished(async () => {
    await session.dispose();
    await store.close();
  });
  const opening = session.startAutoSync();
  if (!input.closeBeforeHello) {
    await waitForSentMessage(socket, 0);
    const hello = socket.sentMessageAt(0);
    socket.emitMessage({
      type: "hello_ack",
      requestId: hello.requestId,
      cursor: 0,
      reauthenticateAfterMs: input.reauthenticateAfterMs,
      policy: { storageLimitBytes: 100_000_000 },
      presenceSupported: true,
      storageStatus: {
        storageUsedBytes: 24_300_000,
        storageLimitBytes: 100_000_000,
      },
    });
    input.afterHello?.(socket);
  }
  await opening;

  return { socket, session, states, errors };
}

export async function waitForSentMessage(socket: MockWebSocket, index: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (socket.sent.length > index) {
      return;
    }

    await Promise.resolve();
  }

  throw new Error(`expected sent websocket message at index ${index}`);
}

type Listener<K extends keyof SyncSocketEvents> = (event: SyncSocketEvents[K]) => void;

export class MockWebSocket implements SyncSocket {
  readonly sent: string[] = [];
  closed = false;
  onSend?: (frame: Record<string, unknown>) => void;
  failNextSend = false;
  private readonly listeners: { [K in keyof SyncSocketEvents]: Set<Listener<K>> } = {
    open: new Set(),
    message: new Set(),
    error: new Set(),
    close: new Set(),
  };

  addEventListener<K extends keyof SyncSocketEvents>(type: K, listener: Listener<K>): void {
    this.listeners[type].add(listener);
  }

  removeEventListener<K extends keyof SyncSocketEvents>(type: K, listener: Listener<K>): void {
    this.listeners[type].delete(listener);
  }

  send(data: string): void {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error("send failed");
    }

    this.sent.push(data);
    this.onSend?.(JSON.parse(data));
  }

  close(): void {
    this.closed = true;
    this.emit("close", { code: 1000, reason: "" });
  }

  emit<K extends keyof SyncSocketEvents>(type: K, event: SyncSocketEvents[K]): void {
    for (const listener of this.listeners[type]) {
      listener(event);
    }
  }

  emitMessage(message: object): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  sentMessageAt(index: number): Record<string, unknown> {
    const sent = this.sent[index];
    if (!sent) {
      throw new Error(`expected sent websocket message at index ${index}`);
    }

    return JSON.parse(sent) as Record<string, unknown>;
  }
}

/** Deliver a reply for the first request after the handshake. */
export async function replyToRequest(
  socket: MockWebSocket,
  response: Record<string, unknown>,
  expectedRequest?: Record<string, unknown>,
) {
  await waitForSentMessage(socket, 1);
  const sent = socket.sentMessageAt(1);
  if (expectedRequest) expect(sent).toMatchObject(expectedRequest);
  socket.emitMessage({ ...response, requestId: sent.requestId });
}

/** Exercise the production client, including isolated history sessions. */
export async function wireRuntime(
  store: SyncStore,
  overrides: Parameters<typeof testPlatform>[0] = {},
) {
  const sockets: MockWebSocket[] = [];
  const runtime = createSyncEngine(
    testPlatform({
      ...overrides,
      createWebSocket() {
        const socket = new MockWebSocket();
        sockets.push(socket);
        socket.onSend = (frame) => {
          if (frame.type === "hello")
            socket.emitMessage({
              type: "hello_ack",
              requestId: frame.requestId,
              cursor: frame.lastKnownCursor,
              policy: { storageLimitBytes: 1000000 },
              storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000000 },
              presenceSupported: true,
            });
        };
        queueMicrotask(() => socket.emit("open", undefined));
        return socket;
      },
    }),
  );
  await runtime.attachVault(store, "vault-1");
  onTestFinished(() => runtime.dispose());
  return { runtime, sockets };
}
