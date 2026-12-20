import { describe, expect, it, vi } from "vitest";
import { testSocketSession } from "../../../../test/helpers/coordinator";
import { BunSocketGateway } from "./socket-gateway";

function mockSocket(sent: number, session = testSocketSession()) {
  return {
    data: { connectionId: crypto.randomUUID(), session },
    readyState: 1 as const,
    send: vi.fn(() => sent),
    getBufferedAmount: vi.fn(() => 0),
    terminate: vi.fn(),
    close: vi.fn(),
  };
}

function setup(sent: number) {
  const gateway = new BunSocketGateway();
  const socket = mockSocket(sent);
  const id = socket.data.connectionId;
  gateway.registerSocket(socket);
  const abort = new AbortController();
  const write = () => gateway.sendSocketBinary(id, new ArrayBuffer(4), abort.signal);
  return { gateway, socket, id, abort, write };
}

describe("BunSocketGateway", () => {
  it("uses the current session for targeted messages, broadcasts and listing", async () => {
    const { gateway, socket, id, write } = setup(4);
    const other = mockSocket(4, testSocketSession({ userId: "other" }));
    gateway.registerSocket(other);
    const updated = testSocketSession({ wantsStorageStatus: true, displayName: "Updated" });
    gateway.attachSocketSession(id, updated);
    expect(gateway.readSocketSession(id)).toBe(updated);
    expect(gateway.listSocketSessions()).toMatchObject([
      { connectionId: id, session: updated },
      { connectionId: other.data.connectionId, session: other.data.session },
    ]);
    const message = { type: "presence_availability", enabled: true } as const;
    expect(await write()).toBe(true);
    expect(gateway.sendSocketMessage(id, message)).toBe(true);
    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(other.send).not.toHaveBeenCalled();
    gateway.broadcastExcept(id, message);
    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(other.send).toHaveBeenCalledWith(JSON.stringify(message));
    const storageStatus = { storageUsedBytes: 5, storageLimitBytes: 10 };
    gateway.broadcastStorageStatus({ storageStatus });
    expect(socket.send).toHaveBeenLastCalledWith(
      JSON.stringify({ type: "storage_status_updated", storageStatus }),
    );
    expect(other.send).toHaveBeenCalledOnce();
    gateway.closeSocket(id, 1012, "restarting");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(other.close).not.toHaveBeenCalled();
  });

  it("ignores late work for a disconnected session after replacement", async () => {
    const { gateway, socket, id, write } = setup(4);
    const active = testSocketSession({ sid: "replacement" });
    const replacement = mockSocket(4, active);
    gateway.registerSocket(replacement);
    expect(socket.close).toHaveBeenCalledWith(4409, "superseded by newer connection");
    gateway.unregisterSocket(socket);
    gateway.attachSocketSession(id, testSocketSession({ authExpiresAt: 0 }));
    gateway.closeSocket(id, 1012, "stale");
    expect(gateway.socketCount()).toBe(1);
    expect(gateway.readSocketSession(id)).toBeNull();
    expect(gateway.readSocketSession(replacement.data.connectionId)).toBe(active);
    expect(await write()).toBe(false);
    expect(gateway.sendSocketMessage(id, { type: "presence_availability", enabled: false })).toBe(
      false,
    );
    expect(replacement.send).not.toHaveBeenCalled();
    expect(replacement.close).not.toHaveBeenCalled();
  });

  it("holds queued binary writes until the socket buffer is empty", async () => {
    const { gateway, socket, write } = setup(-1);
    const settled = vi.fn();
    const sent = Promise.all([write(), write()]).then(settled);
    socket.getBufferedAmount.mockReturnValueOnce(1);
    gateway.handleDrain(socket);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    gateway.handleDrain(socket);
    await sent;
    expect(settled).toHaveBeenCalledWith([true, true]);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it.each(["disconnect", "abort"])("releases queued writes after %s", async (end) => {
    const { gateway, socket, abort, write } = setup(-1);
    const sent = Promise.all([write(), write()]);
    if (end === "disconnect") gateway.unregisterSocket(socket);
    else abort.abort();
    expect(await sent).toEqual([false, false]);
    expect(socket.terminate).toHaveBeenCalledTimes(end === "abort" ? 1 : 0);
  });

  it("does not terminate a socket when a completed transfer is later cancelled", async () => {
    const { gateway, socket, abort, write } = setup(-1);
    const sent = write();
    gateway.handleDrain(socket);
    abort.abort();
    expect(await sent).toBe(true);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it.each(["binary", "text"])("forces a reconnect after a dropped %s frame", async (kind) => {
    const { gateway, socket, id, write } = setup(0);
    const sent =
      kind === "binary"
        ? await write()
        : gateway.sendSocketMessage(id, { type: "presence_availability", enabled: true });
    expect(sent).toBe(false);
    expect(socket.terminate).toHaveBeenCalledOnce();
  });

  it("declines a new binary frame once the session has expired", async () => {
    const { gateway, socket, id, write } = setup(4);
    gateway.attachSocketSession(id, testSocketSession({ authExpiresAt: 0 }));
    expect(await write()).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(1012, "refresh sync credentials");
  });
});
