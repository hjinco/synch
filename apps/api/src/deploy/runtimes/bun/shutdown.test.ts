import { describe, expect, it, onTestFinished, vi } from "vitest";

import { serveBun } from "./server";
import { shutdownBunServer } from "./shutdown";

function listen(fetch: (request: Request) => Promise<Response>, requestTimeoutMs = 300_000) {
	const unused = (): never => { throw new Error("unexpected WebSocket upgrade"); };
	const server = serveBun({
		hostname: "127.0.0.1", port: 0, requestTimeoutMs,
		runtime: () => ({
			coordinatorNamespace: { getOrCreateRuntime: unused },
			syncTokenVerifier: { verifySyncToken: unused },
			fetch,
		}),
	});
	onTestFinished(() => server.terminate());
	return server;
}

it("allows slow responses after receiving the entire request with or without a body", async () => {
	const server = listen(async request => {
		await request.text();
		// Bun rounds short idle timeouts to multi-second timer ticks.
		await new Promise(resolve => setTimeout(resolve, 5_000));
		return new Response("done");
	}, 1_000);
	await Promise.all([{}, { method: "POST", body: "complete" }].map(async init => {
		const response = await fetch(server.url.href, init);
		expect(await response.text()).toBe("done");
	}));
});

describe("shutdownBunServer", () => {
	it.each(["connected", "disconnected"])("waits for a %s HTTP handler before disposing storage", async mode => {
		const started = Promise.withResolvers<void>();
		const aborted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const server = listen(async request => {
			request.signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			started.resolve();
			await release.promise;
			return new Response("done");
		});

		const controller = new AbortController();
		const response = fetch(server.url.href, { signal: controller.signal }).then(
			result => result.text(), () => null,
		);
		await started.promise;
		if (mode === "disconnected") {
			controller.abort();
			await aborted.promise;
		}
		const dispose = vi.fn();
		const shutdown = shutdownBunServer({ server, dispose, timeoutMs: 1_000 });
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(dispose).not.toHaveBeenCalled();
		release.resolve();
		expect(await response).toBe(mode === "connected" ? "done" : null);
		expect(await shutdown).toEqual({ forced: false });
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("force-closes connections after the drain timeout", async () => {
		const server = {
			close: vi.fn(() => new Promise<void>(() => {})),
			terminate: vi.fn(async () => {}),
		};
		const dispose = vi.fn();
		const result = await shutdownBunServer({ server, dispose, timeoutMs: 5, forceSettleMs: 5 });
		expect(result).toEqual({ forced: true });
		expect(server.close).toHaveBeenCalledOnce();
		expect(server.terminate).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
	});

	it("reports a failed shutdown after terminating the remaining connections", async () => {
		const error = new Error("close failed");
		const server = {
			close: vi.fn(async () => { throw error; }),
			terminate: vi.fn(async () => {}),
		};
		const dispose = vi.fn();
		expect(await shutdownBunServer({ server, dispose })).toEqual({ forced: true, error });
		expect(server.terminate).toHaveBeenCalledOnce();
		expect(dispose).toHaveBeenCalledOnce();
	});
});
