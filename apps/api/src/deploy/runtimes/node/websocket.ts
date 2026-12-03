import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData } from "ws";

import { SharingError } from "../../../server/features/sharing/application/types";
import { SYNC_WEBSOCKET_PROTOCOL } from "../../../server/features/sync-access/application";
import { readSyncTokenFromRequest } from "../../../server/features/sync-access/adapters/inbound/http/request-auth";
import { decodeSocketMessage } from "../../../server/features/sync-coordinator/adapters/inbound/websocket/protocol";
import type { NodeCoordinatorNamespace } from "./coordinator-namespace";

const SOCKET_PATH_PATTERN = /^\/v1\/vaults\/([^/]+)\/socket$/;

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
export function createNodeWebSocketUpgradeHandler(runtime: { coordinatorNamespace: NodeCoordinatorNamespace }, publicUrl: string) {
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
		const vaultId = decodeURIComponent(match[1]);
		const request = toFetchRequest(req, url);

		const coordinator = runtime.coordinatorNamespace.getOrCreateRuntime(vaultId);
		await coordinator.ready;

		let session;
		try {
			session = await coordinator.socketConnectionService.prepareSocketSession(
				readSyncTokenFromRequest(request),
				vaultId,
			);
			coordinator.socketConnectionService.assertSessionAccess(session);
		} catch (error) {
			socket.once("finish", () => socket.destroy());
			if (error instanceof SharingError && error.code === "sync_paused") {
				socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Type: application/json\r\n\r\n" +
					JSON.stringify({ error: error.code, message: error.message }));
			} else {
				socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
			}
			return;
		}

		if (closing) {
			socket.destroy();
			return;
		}

		wss.handleUpgrade(req, socket, head, (ws) => {
			const connectionId = coordinator.socketGateway.registerSocket(ws, session);

			ws.on("message", (data, isBinary) => {
				const parsed = decodeSocketMessage(isBinary ? null : decodeText(data));
				if (parsed.type === "session_error") {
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

			track(coordinator.socketConnectionService.completeSocketOpen()).catch((error: unknown) => {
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
			await Promise.allSettled([...pendingTasks]);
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
