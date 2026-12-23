import { expect, onTestFinished } from "vitest";
import { id, transferClient, type ApiRequest } from "./v3-client";

type Frame = Record<string, unknown>;
type Close = { code: number; reason: string };
export type TestSocket = ReturnType<typeof testSocket>;
export type SyncDevice = Awaited<ReturnType<typeof syncDevice>>;
export type SyncFixture = () => Promise<{
  owner: SyncDevice;
  peer: SyncDevice;
  otherVault: () => Promise<SyncDevice>;
  setQuota: (bytes: number) => Promise<void>;
  seedLegacyWholeBlob: (blobId: string, bytes: Uint8Array) => Promise<void>;
}>;

export type Maintenance = {
  sql(query: string): Promise<Record<string, unknown>[]>;
  collect(): Promise<unknown>;
  alarm(): Promise<unknown>;
};

export type MaintainedVault = {
  owner: SyncDevice;
  peer: SyncDevice;
  maintenance: Maintenance;
  seedLegacyWholeBlob: (blobId: string, bytes: Uint8Array) => Promise<void>;
};

export type LifecycleFixture = () => Promise<
  MaintainedVault & {
    invite: () => Promise<{ member: SyncDevice; revoke: () => Promise<unknown> }>;
  }
>;

export async function syncDevice(
  request: ApiRequest,
  vaultId: string,
  issue: (deviceId: string) => Promise<{ token: string }>,
  connect: (token: string) => Promise<TestSocket>,
  deviceId: string = id(),
) {
  const renewToken = async () => (await issue(deviceId)).token;
  const token = await renewToken();
  return {
    ...transferClient(request, token),
    vaultRequest(
      path: string,
      method = "GET",
      body?: BodyInit,
      headers: Record<string, string> = {},
    ) {
      return request(`/v1/vaults/${vaultId}/${path}`, {
        method,
        body,
        headers: { authorization: `Bearer ${token}`, ...headers },
      });
    },
    vaultId,
    token,
    deviceId,
    renewToken,
    connect: () => connect(token),
  };
}

export function testSocket(
  socket: { send(message: string | ArrayBuffer): void; close(): void; readonly readyState: number },
  listen: (receive: (message: Frame) => void, close: (info: Close) => void) => void,
) {
  const closed = Promise.withResolvers<Close>();
  const messages: Frame[] = [];
  let updated = Promise.withResolvers<void>();
  listen(
    (message) => {
      messages.push(message);
      updated.resolve();
      updated = Promise.withResolvers<void>();
    },
    (info) => {
      closed.resolve(info);
      if (socket.readyState < 3) socket.close();
    },
  );
  function close() {
    if (socket.readyState === 1) socket.close();
  }
  onTestFinished(close);
  function send(input: Frame) {
    socket.send(JSON.stringify(input));
  }
  async function next(match: (message: Frame) => boolean) {
    for (;;) {
      const index = messages.findIndex(match);
      if (index >= 0) return messages.splice(index, 1)[0];
      const end = await Promise.race([updated.promise, closed.promise]);
      if (end) throw new Error(`WebSocket closed ${end.code} ${end.reason}`);
    }
  }
  function request(type: string, input: Frame = {}) {
    const requestId = id();
    const client = type === "hello" ? { clientType: "cli", clientVersion: "0.1.0" } : {};
    send({ ...client, ...input, type, requestId });
    return next((msg) => msg.requestId === requestId || msg.type === "session_error");
  }
  return {
    send,
    sendBinary: (frame: ArrayBuffer) => socket.send(frame),
    next,
    request,
    close,
    closed: closed.promise,
    messages,
  };
}

export async function hello(device: SyncDevice, identity: Record<string, string> = {}) {
  const socket = await device.connect();
  const ack = await socket.request("hello", { lastKnownCursor: 0, ...identity });
  expect(ack).toMatchObject({
    type: "hello_ack",
    objectLimits: { maxBlockCipherBytes: 8 * 1024 * 1024 + 32 },
  });
  return socket;
}

export async function expectUsage(socket: TestSocket, cursor: number, storageUsedBytes: number) {
  expect(await socket.request("hello", { lastKnownCursor: cursor })).toMatchObject({
    cursor,
    storageStatus: { storageUsedBytes },
  });
}

export function commit(socket: TestSocket, ...mutations: unknown[]) {
  return socket.request("commit_mutations", { mutations });
}

export function states(socket: TestSocket, sinceCursor = 0) {
  return socket.request("list_entry_states", {
    sinceCursor,
    targetCursor: null,
    after: null,
    limit: 100,
  });
}

export function history(socket: TestSocket, entryId: string) {
  return socket.request("list_entry_versions", { entryId, before: null, limit: 100 });
}
