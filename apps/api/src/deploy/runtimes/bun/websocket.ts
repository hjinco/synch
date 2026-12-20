import type { Server, ServerWebSocket, WebSocketHandler } from "bun";

import { SharingError } from "../../../server/modules/sharing";
import {
  decodeSocketRequest,
  readSyncTokenFromRequest,
  selectSyncWebSocketProtocol,
  syncAccessPublicError,
  type VerifySyncToken,
} from "../../../server/modules/sync";
import { trimmedUuid } from "../../../server/platform/uuid";
import type { BunCoordinatorRuntime } from "./coordinator";
import type { BunCoordinatorNamespace } from "./coordinator-namespace";
import type { BunSocketState } from "./socket-gateway";

const SOCKET_PATH_PATTERN = /^\/v1\/vaults\/([^/]+)\/socket$/;

export type SocketData = BunSocketState & { coordinator: BunCoordinatorRuntime };
export interface UpgradeRuntime {
  coordinatorNamespace: Pick<BunCoordinatorNamespace, "getOrCreateRuntime">;
  syncTokenVerifier: VerifySyncToken;
}

function parseVaultId(encodedVaultId: string): string | null {
  try {
    const parsed = trimmedUuid.safeParse(decodeURIComponent(encodedVaultId));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function reject(status: number, error: string, message: string): Response {
  return Response.json({ error, message }, { status });
}

export function createBunWebSockets(track: <T>(task: Promise<T>) => Promise<T>) {
  const sockets = new Set<ServerWebSocket<SocketData>>();
  const closed = Promise.withResolvers<void>();
  let closing = false;

  async function upgrade(request: Request, server: Server<SocketData>, runtime: UpgradeRuntime) {
    const match = SOCKET_PATH_PATTERN.exec(new URL(request.url).pathname);
    if (!match) return reject(404, "not_found", "unknown route");
    const vaultId = parseVaultId(match[1]);
    if (!vaultId) return reject(400, "invalid_request", "invalid vault id");

    const token = readSyncTokenFromRequest(request);
    try {
      // Verify the token and vault binding before creating any SQLite files.
      await runtime.syncTokenVerifier.verifySyncToken(token, vaultId);
      if (closing || request.signal.aborted) return new Response(null, { status: 503 });
      const coordinator = runtime.coordinatorNamespace.getOrCreateRuntime(vaultId);
      await coordinator.ready;
      const session = await coordinator.socketConnectionService.prepareSocketSession(
        token,
        vaultId,
      );
      if (closing || request.signal.aborted) return new Response(null, { status: 503 });

      // Without an explicit selection Bun can echo the first offered protocol,
      // which may contain credentials. An empty value declines negotiation.
      const protocol = selectSyncWebSocketProtocol(request) ?? "";
      coordinator.socketConnectionService.assertSessionAccess(session);
      if (
        !server.upgrade(request, {
          headers: { "Sec-WebSocket-Protocol": protocol },
          data: { coordinator, session, connectionId: crypto.randomUUID() },
        })
      )
        return reject(400, "invalid_request", "invalid websocket upgrade");
    } catch (error) {
      const mapped = syncAccessPublicError(error);
      if (mapped) return reject(mapped.status, mapped.code, mapped.message);
      if (error instanceof SharingError) return reject(error.status, error.code, error.message);
      throw error;
    }
  }

  const websocket: WebSocketHandler<SocketData> = {
    // Retain the previous ws payload limit and bound outbound buffering.
    maxPayloadLength: 100 * 1024 * 1024,
    closeOnBackpressureLimit: true,
    open(ws) {
      if (closing) {
        ws.close(1012, "server restarting");
        return;
      }
      const { coordinator, session } = ws.data;
      sockets.add(ws);
      coordinator.socketGateway.registerSocket(ws);
      track(coordinator.socketConnectionService.completeSocketOpen(session)).catch(
        (error: unknown) => {
          ws.close(1012, "could not schedule session maintenance");
          console.error("[bun-websocket] completeSocketOpen failed", error);
        },
      );
    },
    message(ws, data) {
      if (closing || !sockets.has(ws)) return;
      const { coordinator, connectionId } = ws.data;
      const frame =
        typeof data === "string"
          ? data
          : data.byteLength === data.buffer.byteLength
            ? data.buffer
            : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      const parsed = decodeSocketRequest(coordinator.socketGateway, connectionId, frame);
      if (parsed)
        track(coordinator.socketMessageHandler.handle(connectionId, parsed)).catch(
          (error: unknown) => {
            console.error("[bun-websocket] message handling failed", error);
          },
        );
    },
    drain(ws) {
      ws.data.coordinator.socketGateway.handleDrain(ws);
    },
    close(ws) {
      if (!sockets.delete(ws)) return;
      const { socketGateway, socketMessageHandler, services } = ws.data.coordinator;
      socketGateway.unregisterSocket(ws);
      track(socketMessageHandler.handleDisconnect(ws.data.connectionId)).catch((error: unknown) => {
        console.error("[bun-websocket] presence disconnect failed", error);
      });
      track(services.handleSocketClose()).catch((error: unknown) => {
        console.error("[bun-websocket] socket close handling failed", error);
      });
      if (closing && !sockets.size) closed.resolve();
    },
  };

  return {
    websocket,
    upgrade,
    async close(code: number, reason: string) {
      closing = true;
      for (const socket of sockets) socket.close(code, reason);
      if (sockets.size) await closed.promise;
    },
    terminate() {
      closing = true;
      for (const socket of sockets) socket.terminate();
    },
  };
}
