import { createTestSyncStore } from "../../../test-support/memory/in-memory-sync-store";
import { testPlatform, testSessionRuntime } from "../../../test-support/platform";
import { createSyncRuntime } from "../../../runtime/host";
import type { SyncStore } from "../../../store/ports";
import { expect, onTestFinished } from "vitest";
import { SyncRealtimeClient } from "../client";
import type { SyncRealtimeCallbacks } from "../../../test-support/remote/session-contracts";
import type { SyncRealtimeClientOptions, SyncSocket, SyncSocketEvents } from "../protocol";

export async function openRealtimeSession(
  input: {
    socket?: MockWebSocket;
    afterHello?: (socket: MockWebSocket) => void;
    callbacks?: Partial<SyncRealtimeCallbacks>;
    closeBeforeHello?: { phase: "connecting" | "open"; code: number; reason: string };
    clientOptions?: Partial<SyncRealtimeClientOptions>;
    helloPolicy?: { storageLimitBytes: number; maxFileSizeBytes: number } | "omitted";
    helloPresenceSupported?: boolean | "omitted";
  } = {},
) {
  const socket = input.socket ?? new MockWebSocket();
  const store = createTestSyncStore();
  const errors: unknown[] = [];
  const states: string[] = [];
  let status: { storageUsedBytes: number; storageLimitBytes: number } | null = null;
  const app = testPlatform({
    onSyncError(error) { errors.push(error); input.callbacks?.onError?.(error as Error); },
    onPresenceUpdated: input.callbacks?.onPresenceUpdated,
    onPresenceCleared: input.callbacks?.onPresenceCleared,
    onPresenceAvailabilityChanged: input.callbacks?.onPresenceAvailabilityChanged,
    setStorageStatus(value) { status = value; if (value) input.callbacks?.onStorageStatusUpdated?.(value); },
  });
  app.diagnostics.record = event => { if (event.type === "connection_state_changed") states.push(event.state); };
  const client = new SyncRealtimeClient({
    create() {
      queueMicrotask(() => {
        const close = input.closeBeforeHello;
        if (close?.phase !== "connecting") socket.emit("open", undefined);
        if (close) socket.emit("close", { code: close.code, reason: close.reason });
      });
      return socket;
    },
  }, { heartbeatIntervalMs: 0, ...input.clientOptions });
  const session = testSessionRuntime({}, app, client);
  session.setStore(store);
  onTestFinished(async () => { await session.dispose(); await store.close(); });
  const opening = session.startAutoSync();
  if (!input.closeBeforeHello) {
    await waitForSentMessage(socket, 0);
    const hello = socket.sentMessageAt(0);
    socket.emitMessage({
      type: "hello_ack",
      requestId: hello.requestId,
      cursor: 0,
      policy:
        input.helloPolicy === "omitted"
          ? undefined
          : (input.helloPolicy ?? { storageLimitBytes: 100_000_000, maxFileSizeBytes: 3_000_000 }),
      storageStatus: {
        storageUsedBytes: 24_300_000,
        storageLimitBytes: 100_000_000,
      },
      ...(input.helloPresenceSupported === "omitted"
        ? {}
        : { presenceSupported: input.helloPresenceSupported ?? true }),
    });

    input.afterHello?.(socket);
  }
  await opening;

  return { socket, session, states, errors, storage() { session.setStorageStatusWatching(true); return status; } };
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
    open: new Set(), message: new Set(), error: new Set(), close: new Set(),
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
export function wireRuntime(store: SyncStore, overrides: Parameters<typeof testPlatform>[0] = {}) {
  const sockets: MockWebSocket[] = [];
  const runtime = createSyncRuntime(testPlatform({
    ...overrides,
    createWebSocket() {
      const socket = new MockWebSocket();
      sockets.push(socket);
      socket.onSend = frame => {
        if (frame.type === "hello") socket.emitMessage({
          type: "hello_ack", requestId: frame.requestId, cursor: frame.lastKnownCursor,
          policy: { storageLimitBytes: 1000000, maxFileSizeBytes: 300000 },
          storageStatus: { storageUsedBytes: 0, storageLimitBytes: 1000000 },
          presenceSupported: true,
        });
      };
      queueMicrotask(() => socket.emit("open", undefined));
      return socket;
    },
  }));
  runtime.setStore(store);
  onTestFinished(() => runtime.dispose());
  return { runtime, sockets };
}
