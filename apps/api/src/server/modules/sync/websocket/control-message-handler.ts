import metadata from "../../../../../metadata.json";
import {
  requiresClientUpdate,
  requiresSessionUpdate,
  UPDATE_REQUIRED_CLOSE_CODE,
} from "../../plugin-version";
import { fileFailure, SOCKET_FILES } from "../v3/socket-files";
import type { ClientSocketMessage } from "./requests";
import {
  socketPolicy,
  type CommitMutationsResult,
  type RestoreEntryVersionResult,
  type RestoreEntryVersionsResult,
  type ServerControlMessage,
} from "./responses";
import type { CoordinatorApi } from "../coordinator-api";
import type { SocketGateway } from "./socket-gateway";
import {
  BLOCK_GET_BATCH,
  BLOCK_PUT_BATCH,
  EntrySyncRequestError,
  StaleSocketSessionError,
  VaultAccessError,
  V3_OBJECT_LIMITS,
  SyncCoordinatorApplicationError,
} from "../../../engine";
import type { CoordinatorSocketMessageHandler } from "./socket-message-handler";
import { SocketPresenceHandler } from "./socket-presence-handler";

export type CoordinatorControlMessageServices = Pick<
  CoordinatorApi,
  | "files"
  | "prepareRenewal"
  | "assertSessionAccess"
  | "reauthenticateAfterMs"
  | "hello"
  | "storageStatus"
  | "requireAccess"
  | "detachLocalVault"
  | "queueCommit"
  | "commitMutations"
  | "listEntryStates"
  | "listEntryVersions"
  | "listDeletedEntries"
  | "restoreEntryVersion"
  | "restoreEntryVersions"
  | "purgeDeletedEntries"
>;

export class CoordinatorControlMessageHandler implements CoordinatorSocketMessageHandler {
  private readonly presence: SocketPresenceHandler;

  constructor(
    private readonly socketService: Pick<
      SocketGateway,
      | "readSocketSession"
      | "attachSocketSession"
      | "sendSocketMessage"
      | "sendSocketBinary"
      | "closeSocket"
      | "broadcastExcept"
      | "broadcastPresenceToWatchers"
      | "broadcastPresenceAvailability"
    >,
    private readonly services: CoordinatorControlMessageServices,
  ) {
    this.presence = new SocketPresenceHandler(socketService);
  }

  // Bun orders socket frames, but HTTP cancellations and new uploads can
  // run while a frame waits. Capture its transfers now and authorize it in
  // handle() using the latest socket session when the queue reaches it.
  async enqueue(
    connectionId: string,
    parsed: ClientSocketMessage,
    queue: (work: () => Promise<void>) => Promise<void>,
  ) {
    if (parsed.type === "put_block_commit" || parsed.type === "get_object")
      return this.handle(connectionId, parsed);
    if (parsed.type !== "commit_mutations") return queue(() => this.handle(connectionId, parsed));
    const session = this.socketService.readSocketSession(connectionId);
    const pending =
      session && !requiresSessionUpdate(session)
        ? this.services.queueCommit(session, parsed)
        : undefined;
    try {
      await queue(() => this.handle(connectionId, parsed, pending?.run));
    } finally {
      pending?.release();
    }
  }

  async handle(
    connectionId: string,
    parsed: ClientSocketMessage,
    queuedCommit?: NonNullable<ReturnType<CoordinatorApi["queueCommit"]>>["run"],
  ): Promise<void> {
    const session = this.socketService.readSocketSession(connectionId);
    if (!session) {
      this.socketService.sendSocketMessage(connectionId, {
        type: "session_error",
        code: "unauthorized",
        message: "socket session is missing",
      });
      this.socketService.closeSocket(connectionId, 4401, "missing socket session");
      return;
    }

    try {
      this.services.requireAccess(session);
    } catch (error) {
      return this.denyAccess(connectionId, error);
    }

    if (requiresSessionUpdate(session)) {
      this.socketService.closeSocket(connectionId, UPDATE_REQUIRED_CLOSE_CODE, "update_required");
      return;
    }
    if (session.helloPending && parsed.type !== "hello" && parsed.type !== "heartbeat") {
      this.socketService.closeSocket(connectionId, 1008, "hello required");
      return;
    }

    const entrySession = () => ({ ...session, connectionId });
    switch (parsed.type) {
      case "get_object":
      case "put_block_commit": {
        try {
          const reply = await this.services.files.run(entrySession(), parsed, (frame, signal) => {
            const current = this.socketService.readSocketSession(connectionId);
            if (!current) return false;
            this.services.requireAccess(current);
            return this.socketService.sendSocketBinary(connectionId, frame, signal);
          });
          if (!reply) return;
          if (reply.broadcastCursor !== null)
            this.broadcastCursor(reply.broadcastCursor, connectionId);
          const current = this.socketService.readSocketSession(connectionId);
          if (!current) return;
          this.services.requireAccess(current);
          this.socketService.sendSocketMessage(connectionId, {
            type: "put_block_commit_result",
            requestId: parsed.requestId,
            result: reply.result,
          });
        } catch (error) {
          if (error instanceof StaleSocketSessionError || error instanceof VaultAccessError) {
            return this.denyAccess(connectionId, error);
          }
          const code =
            error instanceof SyncCoordinatorApplicationError ? error.code : "internal_error";
          this.socketService.sendSocketMessage(
            connectionId,
            fileFailure(parsed.type, parsed.requestId, code, "file transfer failed"),
          );
        }
        return;
      }
      case "reauthenticate": {
        try {
          const prepared = await this.services.prepareRenewal(session, parsed.token);
          // Verification can yield to revocation, expiry, another renewal or a watch update.
          const current = this.socketService.readSocketSession(connectionId);
          if (!current) return;
          this.services.requireAccess(current);
          this.services.assertSessionAccess(prepared);
          const renewed = {
            ...current,
            authExpiresAt: Math.max(current.authExpiresAt, prepared.authExpiresAt),
          };
          this.socketService.attachSocketSession(connectionId, renewed);
          this.socketService.sendSocketMessage(connectionId, {
            type: "reauthenticated",
            requestId: parsed.requestId,
            reauthenticateAfterMs: this.services.reauthenticateAfterMs(renewed),
          });
        } catch (error) {
          if (error instanceof StaleSocketSessionError || error instanceof VaultAccessError) {
            this.socketService.closeSocket(connectionId, 1012, "refresh sync credentials");
            return;
          }
          this.socketService.sendSocketMessage(connectionId, {
            type: "reauthentication_failed",
            requestId: parsed.requestId,
          });
        }
        return;
      }
      case "hello":
        try {
          const client = { type: parsed.clientType, version: parsed.clientVersion };
          if (requiresClientUpdate(client)) {
            this.socketService.closeSocket(
              connectionId,
              UPDATE_REQUIRED_CLOSE_CODE,
              "update_required",
            );
            return;
          }
          const snapshot = await this.services.hello(session, parsed.lastKnownCursor);
          const current = this.socketService.readSocketSession(connectionId);
          if (!current) return;
          this.socketService.attachSocketSession(connectionId, {
            ...current,
            helloPending: false,
            client,
          });
          this.socketService.sendSocketMessage(connectionId, {
            type: "hello_ack",
            apiVersion: metadata.version,
            requestId: parsed.requestId,
            presenceSupported: true,
            ...snapshot,
            policy: socketPolicy(snapshot.policy),
            objectLimits: V3_OBJECT_LIMITS,
            blockPutBatch: BLOCK_PUT_BATCH,
            blockGetBatch: BLOCK_GET_BATCH,
            socketFiles: SOCKET_FILES,
            reauthenticateAfterMs: this.services.reauthenticateAfterMs(session),
          });
        } catch (error) {
          this.socketService.sendSocketMessage(connectionId, {
            type: "session_error",
            code: error instanceof EntrySyncRequestError ? error.code : "hello_failed",
            message: error instanceof Error ? error.message : "hello failed",
          });
        }
        return;
      case "commit_mutations": {
        let result: CommitMutationsResult;
        try {
          result = queuedCommit
            ? await queuedCommit(entrySession())
            : await this.services.commitMutations(entrySession(), parsed);
        } catch (error) {
          this.socketService.sendSocketMessage(connectionId, {
            type: "commit_mutations_failed",
            requestId: parsed.requestId,
            code: error instanceof SyncCoordinatorApplicationError ? error.code : "commit_failed",
            message:
              error instanceof SyncCoordinatorApplicationError ? error.message : "commit failed",
          });
          return;
        }

        this.socketService.sendSocketMessage(connectionId, result.message);
        if (result.broadcastCursor !== null) {
          this.broadcastCursor(result.broadcastCursor, connectionId);
        }
        return;
      }
      case "list_entry_states":
        try {
          this.socketService.sendSocketMessage(
            connectionId,
            await this.services.listEntryStates(entrySession(), parsed),
          );
        } catch (error) {
          this.sendRequestError(
            connectionId,
            parsed.requestId,
            "entry_states_list_failed",
            "entry states list failed",
            error,
          );
        }
        return;
      case "list_entry_versions":
        try {
          this.socketService.sendSocketMessage(
            connectionId,
            await this.services.listEntryVersions(entrySession(), parsed),
          );
        } catch (error) {
          this.sendRequestError(
            connectionId,
            parsed.requestId,
            "entry_versions_list_failed",
            "entry history failed",
            error,
          );
        }
        return;
      case "list_deleted_entries":
        try {
          this.socketService.sendSocketMessage(
            connectionId,
            await this.services.listDeletedEntries(entrySession(), parsed),
          );
        } catch (error) {
          this.sendRequestError(
            connectionId,
            parsed.requestId,
            "deleted_entries_list_failed",
            "deleted entries list failed",
            error,
          );
        }
        return;
      case "restore_entry_version":
      case "restore_entry_versions": {
        let result: RestoreEntryVersionResult | RestoreEntryVersionsResult;
        try {
          result =
            parsed.type === "restore_entry_version"
              ? await this.services.restoreEntryVersion(entrySession(), parsed)
              : await this.services.restoreEntryVersions(entrySession(), parsed);
        } catch (error) {
          this.sendRequestError(
            connectionId,
            parsed.requestId,
            "entry_restore_failed",
            "entry restore failed",
            error,
          );
          return;
        }

        this.socketService.sendSocketMessage(connectionId, result.message);
        if (result.broadcastCursor !== null) {
          this.broadcastCursor(result.broadcastCursor, connectionId);
        }
        return;
      }
      case "purge_deleted_entries":
        try {
          const result = await this.services.purgeDeletedEntries(entrySession(), parsed);
          this.socketService.sendSocketMessage(connectionId, result.message);
        } catch (error) {
          this.sendRequestError(
            connectionId,
            parsed.requestId,
            "deleted_entries_purge_failed",
            "deleted entries purge failed",
            error,
          );
        }
        return;
      case "detach_local_vault":
        try {
          await this.services.detachLocalVault(session);
          this.socketService.sendSocketMessage(connectionId, {
            type: "local_vault_detached",
            requestId: parsed.requestId,
          });
        } catch (error) {
          this.socketService.sendSocketMessage(connectionId, {
            type: "session_error",
            code: "detach_failed",
            message: error instanceof Error ? error.message : "detach failed",
          });
        }
        return;
      case "heartbeat":
        this.socketService.sendSocketMessage(connectionId, {
          type: "heartbeat_ack",
          requestId: parsed.requestId,
        });
        return;
      case "watch_storage_status": {
        const nextSession = {
          ...session,
          wantsStorageStatus: true,
        };
        this.socketService.attachSocketSession(connectionId, nextSession);
        this.socketService.sendSocketMessage(connectionId, {
          type: "storage_status_updated",
          storageStatus: this.services.storageStatus(),
        });
        return;
      }
      case "unwatch_storage_status":
        this.socketService.attachSocketSession(connectionId, {
          ...session,
          wantsStorageStatus: false,
        });
        return;
      case "watch_presence":
        return this.presence.watch(connectionId, session, parsed.entryIds);
      case "unwatch_presence":
        return this.presence.unwatch(connectionId, session);
      case "presence_clear":
        return this.presence.clear(connectionId, session);
      case "presence_update":
        return this.presence.update(connectionId, session, parsed.entryId, parsed.selection);
      default:
        parsed satisfies never;
        this.socketService.sendSocketMessage(connectionId, {
          type: "session_error",
          code: "unsupported_message",
          message: "unsupported websocket message type",
        });
    }
  }

  handleDisconnect(connectionId: string): void {
    this.services.files.disconnect(connectionId);
    this.presence.handleDisconnect(connectionId);
  }

  private denyAccess(connectionId: string, error: unknown): void {
    if (error instanceof StaleSocketSessionError) {
      this.socketService.closeSocket(connectionId, 1012, "refresh sync credentials");
      return;
    }
    const failure = socketAccessFailure(error);
    this.socketService.sendSocketMessage(connectionId, {
      type: "session_error",
      code: failure.code,
      message: error instanceof Error ? error.message : "Vault access could not be verified",
    });
    this.socketService.closeSocket(connectionId, failure.closeCode, failure.reason);
    return;
  }

  private sendRequestError(
    connectionId: string,
    requestId: string,
    type: Extract<ServerControlMessage["type"], `${string}_failed`>,
    fallback: string,
    error: unknown,
  ): void {
    this.socketService.sendSocketMessage(connectionId, {
      type,
      requestId,
      ...websocketRequestError(error, type, fallback),
    });
  }

  broadcastCursor(cursor: number, connectionId?: string): void {
    try {
      this.socketService.broadcastExcept(connectionId, {
        type: "cursor_advanced",
        cursor,
      });
    } catch (error) {
      console.error("[sync-coordinator] cursor broadcast failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function socketAccessFailure(error: unknown) {
  switch (error instanceof VaultAccessError ? error.code : undefined) {
    case "sync_paused":
      return { code: "sync_paused", closeCode: 1013, reason: "sync paused for vault repair" };
    case "sharing_suspended":
      return { code: "sharing_suspended", closeCode: 1013, reason: "shared sync paused" };
    case "vault_access_denied":
      return { code: "unauthorized", closeCode: 4403, reason: "vault access denied" };
    default:
      return {
        code: "access_unavailable",
        closeCode: 1013,
        reason: "vault access temporarily unavailable",
      };
  }
}

function websocketRequestError(
  error: unknown,
  fallbackCode: string,
  fallbackMessage: string,
): { code: string; message: string } {
  const cause = error && typeof error === "object" && "cause" in error ? error.cause : undefined;
  const code = errorCode(error) ?? errorCode(cause) ?? fallbackCode;
  const message = error instanceof Error && error.message.trim() ? error.message : fallbackMessage;
  return { code, message };
}

function errorCode(error: unknown): string | undefined {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code.trim()
  )
    return error.code;
}
