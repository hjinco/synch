import { VaultAccessError } from "../../../engine/errors";
import type {
	ClientControlMessage, CommitMutationsResult,
	RestoreEntryVersionResult, RestoreEntryVersionsResult, ServerControlMessage, SocketSession,
} from "../../../features/sync-coordinator/application/dto/types";
import type { CoordinatorApi } from "../../../features/sync-coordinator/application/services/bind-coordinator-api";
import type {
	LocalVaultConnectionStore,
	HealthStateStore,
	SocketGateway,
	VaultStateStore,
} from "../../../features/sync-coordinator/application/ports/outbound";
import type { CoordinatorSocketMessageHandler } from "./socket-message-handler";
import { SocketPresenceHandler } from "./socket-presence-handler";

export type CoordinatorControlMessageServices = Pick<CoordinatorApi,
	| "detachLocalVault" | "commitMutations" | "listEntryStates" | "listEntryVersions"
	| "listDeletedEntries" | "restoreEntryVersion" | "restoreEntryVersions" | "purgeDeletedEntries"
>;

export class CoordinatorControlMessageHandler
	implements CoordinatorSocketMessageHandler
{
	private readonly presence: SocketPresenceHandler;

	constructor(
		private readonly socketService: Pick<
			SocketGateway,
			| "readSocketSession"
			| "attachSocketSession"
			| "sendSocketMessage"
			| "closeSocket"
			| "broadcastExcept"
			| "broadcastPresenceToWatchers"
			| "broadcastPresenceAvailability"
		>,
		private readonly vaultStateStore: Pick<
			VaultStateStore,
			"currentCursor" | "readVaultLimits"
		>,
		private readonly healthStore: Pick<HealthStateStore, "readStorageStatus">,
		private readonly services: CoordinatorControlMessageServices,
		private readonly healthSummaryScheduler: {
			scheduleSummaryFlush(now?: number): Promise<void>;
		},
		private readonly connections: Pick<
			LocalVaultConnectionStore,
			"recordLocalVaultConnection"
		>,
		private readonly authorize?: (session: SocketSession) => void | Promise<void>,
	) {
		this.presence = new SocketPresenceHandler(socketService);
	}

	async handle(
		connectionId: string,
		parsed: ClientControlMessage,
	): Promise<void> {
		const session = this.socketService.readSocketSession(connectionId);
		if (!session) {
			this.socketService.sendSocketMessage(connectionId, {
				type: "session_error",
				code: "unauthorized",
				message: "socket session is missing",
			});
			this.socketService.closeSocket(
				connectionId,
				4401,
				"missing socket session",
			);
			return;
		}

		try {
			const authorization = this.authorize?.(session);
			if (authorization) await authorization;
		} catch (error) {
			const failure = socketAccessFailure(error);
			this.socketService.sendSocketMessage(connectionId, {
				type: "session_error",
				code: failure.code,
				message: error instanceof Error ? error.message : "Vault access could not be verified",
			});
			this.socketService.closeSocket(connectionId, failure.closeCode, failure.reason);
			return;
		}

		switch (parsed.type) {
			case "hello":
				try {
					const currentCursor = this.vaultStateStore.currentCursor();
					if (parsed.lastKnownCursor > currentCursor) {
						this.socketService.sendSocketMessage(connectionId, {
							type: "session_error",
							code: "cursor_ahead_of_server",
							message:
								"Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.",
						});
						return;
					}
					this.connections.recordLocalVaultConnection(
						session.userId,
						session.localVaultId,
						Date.now(),
					);
					const limits = this.vaultStateStore.readVaultLimits();
					await this.healthSummaryScheduler.scheduleSummaryFlush();
					this.socketService.sendSocketMessage(connectionId, {
						type: "hello_ack",
						requestId: parsed.requestId,
						cursor: this.vaultStateStore.currentCursor(),
						presenceSupported: true,
						policy: {
							storageLimitBytes: limits.storageLimitBytes,
							maxFileSizeBytes: limits.maxFileSizeBytes,
						},
						storageStatus: this.healthStore.readStorageStatus(),
					});
				} catch (error) {
					this.socketService.sendSocketMessage(connectionId, {
						type: "session_error",
						code: "hello_failed",
						message: error instanceof Error ? error.message : "hello failed",
					});
				}
				return;
			case "commit_mutations": {
				let result: CommitMutationsResult;
				try {
					result = await this.services.commitMutations(session, parsed);
				} catch (error) {
					this.socketService.sendSocketMessage(connectionId, {
						type: "commit_mutations_failed",
						requestId: parsed.requestId,
						code: "commit_failed",
						message: error instanceof Error ? error.message : "commit failed",
					});
					return;
				}

				this.socketService.sendSocketMessage(connectionId, result.message);
				if (result.broadcastCursor !== null) {
					this.broadcastCursorExcept(connectionId, result.broadcastCursor);
				}
				return;
			}
			case "list_entry_states":
				try {
					this.socketService.sendSocketMessage(
						connectionId,
						this.services.listEntryStates(session, parsed),
					);
				} catch (error) {
					this.sendRequestError(connectionId, parsed.requestId, "entry_states_list_failed", "entry states list failed", error);
				}
				return;
			case "list_entry_versions":
				try {
					this.socketService.sendSocketMessage(
						connectionId,
						await this.services.listEntryVersions(session, parsed),
					);
				} catch (error) {
					this.sendRequestError(connectionId, parsed.requestId, "entry_versions_list_failed", "entry history failed", error);
				}
				return;
			case "list_deleted_entries":
				try {
					this.socketService.sendSocketMessage(
						connectionId,
						await this.services.listDeletedEntries(session, parsed),
					);
				} catch (error) {
					this.sendRequestError(connectionId, parsed.requestId, "deleted_entries_list_failed", "deleted entries list failed", error);
				}
				return;
			case "restore_entry_version":
			case "restore_entry_versions": {
				let result: RestoreEntryVersionResult | RestoreEntryVersionsResult;
				try {
					result = parsed.type === "restore_entry_version"
						? await this.services.restoreEntryVersion(session, parsed)
						: await this.services.restoreEntryVersions(session, parsed);
				} catch (error) {
					this.sendRequestError(connectionId, parsed.requestId, "entry_restore_failed", "entry restore failed", error);
					return;
				}

				this.socketService.sendSocketMessage(connectionId, result.message);
				if (result.broadcastCursor !== null) {
					this.broadcastCursorExcept(connectionId, result.broadcastCursor);
				}
				return;
			}
			case "purge_deleted_entries":
				try {
					const result = await this.services.purgeDeletedEntries(session, parsed);
					this.socketService.sendSocketMessage(connectionId, result.message);
				} catch (error) {
					this.sendRequestError(connectionId, parsed.requestId, "deleted_entries_purge_failed", "deleted entries purge failed", error);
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
					storageStatus: this.healthStore.readStorageStatus(),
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
		this.presence.handleDisconnect(connectionId);
	}

	private sendRequestError(
		connectionId: string,
		requestId: string,
		type: Extract<ServerControlMessage["type"], `${string}_failed`>,
		fallback: string,
		error: unknown,
	): void {
		this.socketService.sendSocketMessage(connectionId, {
			type, requestId, ...websocketRequestError(error, type, fallback),
		});
	}

	private broadcastCursorExcept(connectionId: string, cursor: number): void {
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
			return { code: "access_unavailable", closeCode: 1013, reason: "vault access temporarily unavailable" };
	}
}

function websocketRequestError(
	error: unknown,
	fallbackCode: string,
	fallbackMessage: string,
): { code: string; message: string } {
	const cause = error && typeof error === "object" && "cause" in error ? error.cause : undefined;
	const code = errorCode(error) ?? errorCode(cause) ?? fallbackCode;
	const message =
		error instanceof Error && error.message.trim()
			? error.message
			: fallbackMessage;
	return { code, message };
}

function errorCode(error: unknown): string | undefined {
	if (error && typeof error === "object" && "code" in error &&
		typeof error.code === "string" && error.code.trim()) return error.code;
}
