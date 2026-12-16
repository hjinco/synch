import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData } from "ws";

import { SharingError } from "../../../server/modules/sharing";
import {
	decodeSocketMessage,
	isSocketDecodeError,
	readSyncTokenFromRequest,
	syncAccessPublicError,
	SYNC_WEBSOCKET_PROTOCOL,
	type VerifySyncToken,
} from "../../../server/modules/sync";
import { trimmedUuid } from "../../../server/platform/uuid";
import type { NodeCoordinatorNamespace } from "./coordinator-namespace";

const SOCKET_PATH_PATTERN = /^\/v1\/vaults\/([^/]+)\/socket$/;

const HTTP_STATUS_TEXT: Record<number, string> = {
	400: "Bad Request",
	401: "Unauthorized",
	403: "Forbidden",
	404: "Not Found",
	409: "Conflict",
	429: "Too Many Requests",
	503: "Service Unavailable",
};

function writeHttpError(
	socket: Duplex,
	status: number,
	body: { error: string; message: string },
): void {
	const reason = HTTP_STATUS_TEXT[status] ?? "Error";
	const payload = JSON.stringify(body);
	socket.once("finish", () => socket.destroy());
	socket.end(
		`HTTP/1.1 ${status} ${reason}\r\n` +
			"Connection: close\r\n" +
			"Content-Type: application/json; charset=utf-8\r\n" +
			`Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n` +
			payload,
	);
}

function parseVaultId(encodedVaultId: string): string | null {
	let decoded: string;
	try {
		decoded = decodeURIComponent(encodedVaultId);
	} catch {
		return null;
	}
	const parsed = trimmedUuid.safeParse(decoded);
	return parsed.success ? parsed.data : null;
}

function toFetchRequest(req: IncomingMessage, url: URL): Request {
	const headers = new Headers();
	for (const [key, value] of Object.entries(req.headers)) {
		if (value === undefined) {
			continue;
		}
		for (const entry of Array.isArray(value) ? value : [value]) {
			headers.append(key, entry);
		}
	}
	return new Request(url, { method: req.method ?? "GET", headers });
}

function decodeText(data: RawData): string {
	if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
	if (Buffer.isBuffer(data)) return data.toString("utf8");
	return Buffer.from(data).toString("utf8");
}

/**
 * Wires `/v1/vaults/:vaultId/socket` upgrades to the right vault's
 * in-process coordinator. Shared between the real CLI entrypoint
 * (`deploy/targets/node-community/main.ts`) and tests that boot the runtime against an ephemeral
 * port, so both exercise the exact same upgrade path.
 */
export function createNodeWebSocketUpgradeHandler(
	runtime: {
		coordinatorNamespace: NodeCoordinatorNamespace;
		syncTokenVerifier: VerifySyncToken;
	},
	publicUrl: string,
) {
	const pendingTasks = new Set<Promise<unknown>>();
	let closing = false;
	const wss = new WebSocketServer({
		noServer: true,
		handleProtocols: (protocols) =>
			protocols.has(SYNC_WEBSOCKET_PROTOCOL) ? SYNC_WEBSOCKET_PROTOCOL : false,
	});

	async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
		if (closing) {
			socket.destroy();
			return;
		}
		const url = new URL(req.url ?? "/", publicUrl);
		const match = SOCKET_PATH_PATTERN.exec(url.pathname);
		if (!match) {
			socket.destroy();
			return;
		}
		const vaultId = parseVaultId(match[1]);
		if (!vaultId) {
			writeHttpError(socket, 400, {
				error: "invalid_request",
				message: "invalid vault id",
			});
			return;
		}
		const request = toFetchRequest(req, url);
		const token = readSyncTokenFromRequest(request);

		let coordinator;
		let session;
		try {
			// Verify the sync token and vault binding before opening a per-vault SQLite coordinator.
			await runtime.syncTokenVerifier.verifySyncToken(token, vaultId);
			coordinator = runtime.coordinatorNamespace.getOrCreateRuntime(vaultId);
			await coordinator.ready;
			session = await coordinator.socketConnectionService.prepareSocketSession(
				token,
				vaultId,
			);
			coordinator.socketConnectionService.assertSessionAccess(session);
		} catch (error) {
			const mapped = syncAccessPublicError(error);
			if (mapped) {
				writeHttpError(socket, mapped.status, {
					error: mapped.code,
					message: mapped.message,
				});
				return;
			}
			if (error instanceof SharingError) {
				writeHttpError(socket, error.status, {
					error: error.code,
					message: error.message,
				});
				return;
			}
			throw error;
		}

		if (closing) {
			socket.destroy();
			return;
		}

		wss.handleUpgrade(req, socket, head, (ws) => {
			ws.binaryType = "arraybuffer";
			const connectionId = coordinator.socketGateway.registerSocket(ws, session);

			ws.on("message", (data, isBinary) => {
				const frame = isBinary ? (data instanceof ArrayBuffer ? data : null) : decodeText(data);
				const parsed = decodeSocketMessage(frame);
				if (isSocketDecodeError(parsed)) {
					coordinator.socketGateway.sendSocketMessage(connectionId, parsed);
					return;
				}
				track(coordinator.socketMessageHandler.handle(connectionId, parsed))
					.catch((error: unknown) => {
						console.error("[node-websocket] message handling failed", error);
					});
			});
			let disconnected = false;
			const onDisconnect = () => {
				if (disconnected) {
					return;
				}
				disconnected = true;
				track(
					Promise.resolve(
						coordinator.socketMessageHandler.handleDisconnect(connectionId),
					),
				).catch((error: unknown) => {
					console.error("[node-websocket] presence disconnect failed", error);
				});
				coordinator.socketGateway.unregisterSocket(ws);
				track(coordinator.services.handleSocketClose()).catch((error: unknown) => {
					console.error("[node-websocket] socket close handling failed", error);
				});
			};
			ws.on("close", onDisconnect);
			ws.on("error", onDisconnect);

			track(coordinator.socketConnectionService.completeSocketOpen(session)).catch((error: unknown) => {
				ws.close(1012, "could not schedule session maintenance");
				console.error("[node-websocket] completeSocketOpen failed", error);
			});
		});
	}

	function track<T>(task: Promise<T>): Promise<T> {
		pendingTasks.add(task);
		void task.then(
			() => pendingTasks.delete(task),
			() => pendingTasks.delete(task),
		);
		return task;
	}

	async function drainPendingTasks(): Promise<void> {
		while (pendingTasks.size > 0) {
			await Promise.allSettled(pendingTasks);
		}
	}

	async function close(code: number, reason: string): Promise<void> {
		closing = true;
		for (const ws of wss.clients) {
			if (ws.readyState === ws.OPEN) {
				ws.close(code, reason);
			}
		}
		await new Promise<void>((resolve, reject) => {
			wss.close((error) => {
				if (error) {
					reject(error);
					return;
				}
				resolve();
			});
		});
		await drainPendingTasks();
	}

	function terminate(): void {
		closing = true;
		for (const ws of wss.clients) {
			ws.terminate();
		}
	}

	return {
		wss,
		handleUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => {
			void track(handleUpgrade(req, socket, head)).catch((error: unknown) => {
				console.error("[node-websocket] upgrade failed", error);
				socket.destroy();
			});
		},
		close,
		terminate,
	};
}
