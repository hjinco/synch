import { describe, expect, it, vi } from "vitest";
import { testSocketSession } from "../../../../test/helpers/coordinator";
import { BunSocketGateway } from "./socket-gateway";

function setup(sent: number) {
	const gateway = new BunSocketGateway();
	const socket = {
		readyState: 1 as const,
		send: vi.fn(() => sent),
		getBufferedAmount: vi.fn(() => 0),
		terminate: vi.fn(),
		close: vi.fn(),
	};
	const id = gateway.registerSocket(socket, testSocketSession());
	const abort = new AbortController();
	const write = () => gateway.sendSocketBinary(id, new ArrayBuffer(4), abort.signal);
	return { gateway, socket, id, abort, write };
}

describe("BunSocketGateway", () => {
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
		const sent = write();
		if (end === "disconnect") gateway.unregisterSocket(socket);
		else abort.abort();
		expect(await sent).toBe(false);
		expect(socket.terminate).toHaveBeenCalledTimes(end === "abort" ? 1 : 0);
	});

	it("does not terminate a socket when a completed transfer is later cancelled", async () => {
		const { gateway, socket, abort, write } = setup(-1);
		const sent = write();
		gateway.handleDrain(socket);
		expect(await sent).toBe(true);
		abort.abort();
		expect(socket.terminate).not.toHaveBeenCalled();
	});

	it.each(["binary", "text"])("forces a reconnect after a dropped %s frame", async (kind) => {
		const { gateway, socket, id, write } = setup(0);
		const sent = kind === "binary" ? await write() :
			gateway.sendSocketMessage(id, { type: "presence_availability", enabled: true });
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
