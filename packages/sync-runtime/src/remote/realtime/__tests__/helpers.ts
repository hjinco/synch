import { expect } from "vitest";
import { SyncRealtimeClient } from "../client";
import type { CommitMutationPayload, SyncRealtimeCallbacks, SyncRealtimeSession } from "../../../realtime-contracts";
import type { SyncRealtimeClientOptions, SyncSocket, SyncSocketEvents } from "../protocol";

export function createMutation(): CommitMutationPayload {
  return {
    mutationId: "mutation-1",
    entryId: "entry-1",
    op: "upsert",
    baseRevision: 0,
    blobId: "blob-1",
    encryptedMetadata: "metadata",
  };
}

export function realtimeCallbacks(overrides: Partial<SyncRealtimeCallbacks> = {}): SyncRealtimeCallbacks {
  return {
    onCursorAdvanced() {},
    onStorageStatusUpdated() {},
    onPolicyUpdated() {},
    onPresenceUpdated() {},
    onPresenceCleared() {},
    onPresenceAvailabilityChanged() {},
    onClose() {},
    onError(error) { throw error; },
    ...overrides,
  };
}

export async function openRealtimeSession(
  input: {
    socket?: MockWebSocket;
    afterHello?: (socket: MockWebSocket) => void;
    callbacks?: Partial<SyncRealtimeCallbacks>;
    clientOptions?: Partial<SyncRealtimeClientOptions>;
    helloPolicy?: { storageLimitBytes: number; maxFileSizeBytes: number } | "omitted";
    helloStorageStatus?: { storageUsedBytes: number; storageLimitBytes: number };
    helloPresenceSupported?: boolean | "omitted";
  } = {},
): Promise<{ socket: MockWebSocket; session: SyncRealtimeSession }> {
  const socket = input.socket ?? new MockWebSocket();
  const client = new SyncRealtimeClient(
    { create: () => socket },
    { heartbeatIntervalMs: 0, ...input.clientOptions },
  );

  const openPromise = client.openSession(
    "http://127.0.0.1:8787",
    { token: "token-1", expiresAt: 100, vaultId: "vault-1", localVaultId: "local-vault-1" },
    0,
    realtimeCallbacks(input.callbacks),
  );

  socket.emit("open", undefined);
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
    storageStatus: input.helloStorageStatus ?? {
      storageUsedBytes: 24_300_000,
      storageLimitBytes: 100_000_000,
    },
    ...(input.helloPresenceSupported === "omitted"
      ? {}
      : { presenceSupported: input.helloPresenceSupported ?? true }),
  });

  input.afterHello?.(socket);
  return { socket, session: await openPromise };
}

export async function waitForSentMessage(socket: MockWebSocket, index: number): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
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
  }

  close(): void {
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
