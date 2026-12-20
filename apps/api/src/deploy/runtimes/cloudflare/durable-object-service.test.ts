import { V3_OBJECT_LIMITS } from "../../../server/engine";
import { describe, expect, it, vi } from "vitest";

import { CoordinatorSocketService } from "./durable-object-service";
import type { SocketSession } from "../../../server/engine";

const OPEN = 1;
const CLOSED = 3;

describe("CoordinatorSocketService", () => {
  it("bounds pending binary bytes across slow readers of the same vault", () => {
    const reader = testSocket(testSession());
    const busy = testSocket(testSession());
    Object.assign(busy, { bufferedAmount: 9 * 1024 * 1024 });
    const service = new CoordinatorSocketService(testDurableObjectState([reader, busy]));
    const id = service.connectionIdFor(reader);
    expect(() => service.sendSocketBinary(id, new ArrayBuffer(48))).toThrow("transfer_busy");
    expect(reader.send).not.toHaveBeenCalled();
    Object.assign(busy, { bufferedAmount: 0 });
    expect(service.sendSocketBinary(id, new ArrayBuffer(48))).toBe(true);
  });

  it("lists and closes live sockets with one platform enumeration", () => {
    const first = testSocket(testSession());
    const second = testSocket(testSession());
    const closed = testSocket(testSession(), { readyState: CLOSED });
    const state = testDurableObjectState([first, closed, second]);
    const service = new CoordinatorSocketService(state);

    const sessions = service.listSocketSessions();
    expect(sessions).toHaveLength(2);
    for (const socket of sessions) socket.close(1012, "refresh sync credentials");

    expect(state.getWebSockets).toHaveBeenCalledTimes(1);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    expect(closed.close).not.toHaveBeenCalled();
  });

  it("preserves client information through subscriptions and hibernation", () => {
    const session = testSession({ accessVersion: 3, client: { type: "cli", version: "99.0.0" } });
    const socket = testSocket(session);
    const state = testDurableObjectState([socket]);
    const service = new CoordinatorSocketService(state);
    const connectionId = service.connectionIdFor(socket);
    const updated = { ...session, wantsStorageStatus: true };
    service.attachSocketSession(connectionId, updated);
    const restored = new CoordinatorSocketService(state);
    restored.revalidateSockets();
    expect(restored.readSocketSession(connectionId)).toEqual(updated);
    expect(socket.close).not.toHaveBeenCalled();
  });

  it("closes outdated and unidentified sessions on wake while allowing an initial hello", () => {
    const stale = testSocket(testSession({ client: { type: "cli", version: "0.0.0" } }));
    const current = testSocket(
      testSession({ client: { type: "obsidian-plugin", version: "99.0.0" } }),
    );
    const legacy = testSocket(testSession());
    const pending = testSocket(testSession({ helloPending: true }));
    const state = testDurableObjectState([stale, current, legacy, pending]);
    new CoordinatorSocketService(state).revalidateSockets();
    expect(stale.close).toHaveBeenCalledExactlyOnceWith(4406, "update_required");
    expect(stale.send).not.toHaveBeenCalled();
    expect(current.close).not.toHaveBeenCalled();
    expect(legacy.close).toHaveBeenCalledExactlyOnceWith(4406, "update_required");
    expect(pending.close).not.toHaveBeenCalled();
  });

  it("isolates a malformed client attachment from other sessions on wake", () => {
    const malformed = testSocket(testSession({ client: { type: "cli", version: "invalid" } }));
    const current = testSocket(testSession({ client: { type: "cli", version: "99.0.0" } }));
    new CoordinatorSocketService(testDurableObjectState([malformed, current])).revalidateSockets();
    expect(malformed.close).toHaveBeenCalledExactlyOnceWith(4406, "update_required");
    expect(current.close).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN, "3", null])(
    "rejects an invalid stored access version: %s",
    (accessVersion) => {
      const socket = testSocket({ ...testSession(), accessVersion } as SocketSession);
      const service = new CoordinatorSocketService(testDurableObjectState([socket]));
      expect(service.readSocketSession(service.connectionIdFor(socket))).toBeNull();
    },
  );

  it("closes superseded sockets even when their final message races with close", () => {
    const current = testSocket(testSession({ localVaultId: "local-vault-1" }));
    const superseded = testSocket(testSession({ localVaultId: "local-vault-1" }));
    superseded.send.mockImplementation(() => {
      throw new TypeError("Can't call WebSocket send() after close().");
    });
    const service = new CoordinatorSocketService(testDurableObjectState([current, superseded]));

    expect(() => service.closeSupersededSockets(current, testSession())).not.toThrow();

    expect(superseded.send).toHaveBeenCalledTimes(1);
    expect(superseded.close).toHaveBeenCalledWith(4409, "superseded by newer connection");
  });

  it("treats sockets already closed by the platform as already superseded", () => {
    const current = testSocket(testSession({ localVaultId: "local-vault-1" }));
    const superseded = testSocket(testSession({ localVaultId: "local-vault-1" }), {
      readyState: CLOSED,
    });
    const service = new CoordinatorSocketService(testDurableObjectState([current, superseded]));

    expect(() => service.closeSupersededSockets(current, testSession())).not.toThrow();

    expect(superseded.send).not.toHaveBeenCalled();
    expect(superseded.close).not.toHaveBeenCalled();
  });

  it("encodes engine updates and only sends storage updates to subscribers", () => {
    const watcher = testSocket(testSession({ wantsStorageStatus: true }));
    const other = testSocket(testSession({ wantsStorageStatus: false }));
    const service = new CoordinatorSocketService(testDurableObjectState([watcher, other]));
    const storageStatus = { storageUsedBytes: 10, storageLimitBytes: 100 };
    const policy = { storageLimitBytes: 100 };

    service.broadcastStorageStatus({ storageStatus });
    service.broadcastPolicyUpdated({ policy, storageStatus });

    const updated = {
      type: "policy_updated",
      policy: { ...policy, maxFileSizeBytes: 0 },
      storageStatus,
      objectLimits: V3_OBJECT_LIMITS,
    };
    expect(watcher.send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([
      { type: "storage_status_updated", storageStatus },
      updated,
    ]);
    expect(other.send.mock.calls.map(([frame]) => JSON.parse(frame))).toEqual([updated]);
  });

  it("sends presence messages only to watchers on the same entry", () => {
    const watcher = testSocket(
      testSession({
        wantsPresence: true,
        presenceWatchEntryIds: ["entry-1", "entry-2"],
      }),
    );
    const ignored = testSocket(
      testSession({ wantsPresence: true, presenceWatchEntryIds: ["entry-3"] }),
    );
    const sender = testSocket(testSession({ presenceEntryId: "entry-1" }));
    const service = new CoordinatorSocketService(
      testDurableObjectState([watcher, ignored, sender]),
    );

    service.broadcastPresenceToWatchers("entry-2", service.connectionIdFor(sender), {
      type: "presence_cleared",
      presenceId: service.connectionIdFor(sender),
    });

    expect(watcher.send).toHaveBeenCalledTimes(1);
    expect(ignored.send).not.toHaveBeenCalled();
    expect(sender.send).not.toHaveBeenCalled();
  });

  it("broadcasts presence availability to all presence watchers", () => {
    const watcher = testSocket(testSession({ wantsPresence: true }));
    const secondWatcher = testSocket(testSession({ wantsPresence: true }));
    const ignored = testSocket(testSession());
    const service = new CoordinatorSocketService(
      testDurableObjectState([watcher, secondWatcher, ignored]),
    );

    expect(service.broadcastPresenceAvailability()).toBe(true);
    const message = JSON.stringify({
      type: "presence_availability",
      enabled: true,
    });
    expect(watcher.send).toHaveBeenCalledWith(message);
    expect(secondWatcher.send).toHaveBeenCalledWith(message);
    expect(ignored.send).not.toHaveBeenCalled();
  });

  it("closes a legacy attachment without session binding on wake", () => {
    const socket = {
      readyState: OPEN,
      send: vi.fn(),
      close: vi.fn(),
      deserializeAttachment: vi.fn(() => ({
        connectionId: "conn-1",
        userId: "user-1",
        localVaultId: "local-vault-1",
        vaultId: "vault-1",
      })),
    } as unknown as WebSocket;
    const service = new CoordinatorSocketService(testDurableObjectState([socket]));

    expect(service.readSocketSession("conn-1")).toBeNull();
    service.revalidateSockets();
    expect(socket.close).toHaveBeenCalledWith(1012, "refresh sync credentials");
  });
});

function testSession(overrides: Partial<SocketSession> = {}): SocketSession {
  return {
    userId: "user-1",
    localVaultId: "local-vault-1",
    vaultId: "vault-1",
    displayName: "User",
    sid: "sid-1",
    authExpiresAt: Number.MAX_SAFE_INTEGER,
    wantsStorageStatus: false,
    wantsPresence: false,
    presenceEntryId: null,
    presenceWatchEntryIds: [],
    ...overrides,
  };
}

function testDurableObjectState(sockets: WebSocket[]): DurableObjectState {
  return {
    getWebSockets: vi.fn(() => sockets),
  } as unknown as DurableObjectState;
}

function testSocket(
  session: SocketSession,
  { readyState = OPEN }: { readyState?: number } = {},
): WebSocket & {
  send: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  let attachment: unknown = session;
  return {
    bufferedAmount: 0,
    readyState,
    send: vi.fn(),
    close: vi.fn(),
    deserializeAttachment: () => attachment,
    serializeAttachment: (value: unknown) => {
      attachment = value;
    },
  } as unknown as WebSocket & {
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  };
}
