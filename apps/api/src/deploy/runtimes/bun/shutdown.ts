import type { serveBun } from "./server";

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
const DEFAULT_FORCE_SETTLE_MS = 1_000;

export interface ShutdownResult {
	forced: boolean;
	error?: unknown;
}

/**
 * Stops accepting work, waits for active HTTP/WebSocket work to drain, and
 * only then releases runtime storage. A bounded force-close keeps shutdown
 * from hanging forever on an unresponsive client.
 */
export async function shutdownBunServer(input: {
	server: Pick<ReturnType<typeof serveBun>, "close" | "terminate">;
	dispose: () => void | Promise<void>;
	timeoutMs?: number;
	forceSettleMs?: number;
}): Promise<ShutdownResult> {
	const closing = input.server.close().then(
		() => ({ status: "closed" as const }),
		(error: unknown) => ({ status: "failed" as const, error }),
	);

	const result = await withTimeout(
		closing,
		input.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
		{ status: "timed_out" as const },
	);

	if (result.status === "closed") {
		await input.dispose();
		return { forced: false };
	}

	const forced = Promise.all([closing, input.server.terminate()]).then(
		([result]) => result,
		(error: unknown) => ({ status: "failed" as const, error }),
	);
	const settled = await withTimeout(forced, input.forceSettleMs ?? DEFAULT_FORCE_SETTLE_MS, result);
	await input.dispose();

	return {
		forced: true,
		...(settled.status === "failed" ? { error: settled.error } : {}),
	};
}

async function withTimeout<T, U>(task: Promise<T>, timeoutMs: number, timeoutValue: U): Promise<T | U> {
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			task,
			new Promise<U>((resolve) => {
				timeout = setTimeout(() => resolve(timeoutValue), timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timeout);
	}
}
