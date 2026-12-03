import type {
	VerifiedVaultAccess,
	VaultAccessDecision,
} from "../../../server/features/sync-coordinator/application/services/sync-access-service";
import { DurableObject } from "cloudflare:workers";
import { apiError } from "../../../server/http/errors";
import type { CoordinatorApi } from "../../../server/features/sync-coordinator/application/services/bind-coordinator-api";
import { formatLogError, formatRequestForLog } from "../../../server/platform/logging";
import { SyncCoordinatorApplicationError } from "../../../server/features/sync-coordinator/application/errors/coordinator-errors";
import { createCoordinatorRuntime, type CoordinatorPolicyFactory } from "./coordinator";
import { decodeSocketMessage } from "../../../server/features/sync-coordinator/adapters/inbound/websocket/protocol";

const ALARM_FAILURE_RETRY_MS = 30 * 1000;

export abstract class CloudflareSyncCoordinator extends DurableObject {
	private readonly runtime: ReturnType<typeof createCoordinatorRuntime>;

	protected constructor(ctx: DurableObjectState, env: Env, policy: CoordinatorPolicyFactory) {
		super(ctx, env);
		this.runtime = createCoordinatorRuntime(ctx, env, policy);
	}

	// This method is exposed only on the internal namespace binding, never HTTP.
	async authorizeSyncAccess(
		input: VerifiedVaultAccess,
	): Promise<VaultAccessDecision> {
		await this.runtime.ready;
		return this.runtime.authorizeSyncAccess(input);
	}

	async fetch(request: Request): Promise<Response> {
		try {
			await this.runtime.ready;
			return await this.runtime.app.fetch(request);
		} catch (error) {
			this.logError("fetch", error, request);
			return internalErrorResponse();
		}
	}

	async webSocketMessage(
		ws: WebSocket,
		message: string | ArrayBuffer,
	): Promise<void> {
		let connectionId: string | null = null;
		try {
			connectionId = this.runtime.socketGateway.connectionIdFor(ws);
			await this.runtime.ready;
			if (!connectionId) return;
			const parsed = decodeSocketMessage(message);
			if (parsed.type === "session_error") {
				this.runtime.socketGateway.sendSocketMessage(connectionId, parsed);
				return;
			}
			await this.runtime.socketMessageHandler.handle(connectionId, parsed);
		} catch (error) {
			this.logError("webSocketMessage", error);
			if (connectionId) this.sendInternalSocketError(connectionId);
		}
	}

	commitMutations(...args: Parameters<CoordinatorApi["commitMutations"]>) {
		return this.withRpcError("commitMutations", () => this.runtime.services.commitMutations(...args));
	}

	commitMutation(...args: Parameters<CoordinatorApi["commitMutation"]>) {
		return this.withRpcError("commitMutation", () => this.runtime.services.commitMutation(...args));
	}

	listEntryStates(...args: Parameters<CoordinatorApi["listEntryStates"]>) {
		return this.withRpcError("listEntryStates", () => this.runtime.services.listEntryStates(...args));
	}

	listEntryVersions(...args: Parameters<CoordinatorApi["listEntryVersions"]>) {
		return this.withRpcError("listEntryVersions", () => this.runtime.services.listEntryVersions(...args));
	}

	listDeletedEntries(...args: Parameters<CoordinatorApi["listDeletedEntries"]>) {
		return this.withRpcError("listDeletedEntries", () => this.runtime.services.listDeletedEntries(...args));
	}

	restoreEntryVersion(...args: Parameters<CoordinatorApi["restoreEntryVersion"]>) {
		return this.withRpcError("restoreEntryVersion", () => this.runtime.services.restoreEntryVersion(...args));
	}

	restoreEntryVersions(...args: Parameters<CoordinatorApi["restoreEntryVersions"]>) {
		return this.withRpcError("restoreEntryVersions", () => this.runtime.services.restoreEntryVersions(...args));
	}

	purgeDeletedEntries(...args: Parameters<CoordinatorApi["purgeDeletedEntries"]>) {
		return this.withRpcError("purgeDeletedEntries", () => this.runtime.services.purgeDeletedEntries(...args));
	}

	async runGc(): Promise<void> {
		await this.withRpcError("runGc", () => this.runtime.services.runGc());
	}

	repairSyncState(vaultId: string) {
		return this.withRpcError("repairSyncState", () =>
			this.runtime.services.repairSyncState(vaultId),
		);
	}

	async flushHealthSummary(): Promise<void> {
		await this.withRpcError("flushHealthSummary", () =>
			this.runtime.services.flushHealthSummary(),
		);
	}

	async alarm(alarmInfo?: AlarmInvocationInfo): Promise<void> {
		try {
			await this.runtime.ready;
			await this.runtime.services.handleAlarm();
		} catch (error) {
			console.error("[sync-coordinator] durable object alarm failed", {
				objectId: this.ctx.id.toString(),
				alarmInfo,
				error: formatLogError(error),
			});
			try {
				const retryAt = Date.now() + ALARM_FAILURE_RETRY_MS;
				await this.ctx.storage.setAlarm(retryAt);
				console.error(
					"[sync-coordinator] durable object alarm retry scheduled",
					{
						objectId: this.ctx.id.toString(),
						retryAt,
					},
				);
			} catch (retryError) {
				console.error(
					"[sync-coordinator] durable object alarm retry scheduling failed",
					{
						objectId: this.ctx.id.toString(),
						error: formatLogError(retryError),
					},
				);
				throw error;
			}
		}
	}

	async webSocketClose(
		ws: WebSocket,
		_code: number,
		_reason: string,
		_wasClean: boolean,
	): Promise<void> {
		await this.handleWebSocketTermination(ws, "webSocketClose");
	}

	async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
		await this.handleWebSocketTermination(ws, "webSocketError");
	}

	private async withRpcError<T>(
		operationName: string,
		operation: () => T | Promise<T>,
	): Promise<T> {
		try {
			await this.runtime.ready;
			return await operation();
		} catch (error) {
			const mappedError = mapCoordinatorRpcError(error);
			if (mappedError === error) {
				this.logError("rpc:" + operationName, error);
			}
			throw mappedError;
		}
	}

	private async handleWebSocketTermination(
		ws: WebSocket,
		operationName: "webSocketClose" | "webSocketError",
	): Promise<void> {
		let connectionId: string | null = null;
		try {
			connectionId = this.runtime.socketGateway.connectionIdFor(ws);
		} catch (error) {
			this.logError(operationName + ":connection", error);
		}

		try {
			await this.runtime.ready;
		} catch (error) {
			this.logError(operationName + ":ready", error);
			return;
		}

		if (connectionId) {
			try {
				this.runtime.socketMessageHandler.handleDisconnect(connectionId);
			} catch (error) {
				this.logError(operationName + ":disconnect", error);
			}
		}

		try {
			await this.runtime.services.handleSocketClose();
		} catch (error) {
			this.logError(operationName + ":cleanup", error);
		}
	}

	private sendInternalSocketError(connectionId: string): void {
		try {
			this.runtime.socketGateway.sendSocketMessage(connectionId, {
				type: "session_error",
				code: "internal_error",
				message: "unexpected server error",
			});
		} catch (error) {
			this.logError("webSocketMessage:error-response", error);
		}
	}

	private logError(source: string, error: unknown, request?: Request): void {
		console.error("[sync-coordinator] " + source + " failed", {
			objectId: this.ctx.id.toString(),
			request: request ? formatRequestForLog(request) : undefined,
			error: formatLogError(error),
		});
	}
}

function internalErrorResponse(): Response {
	return Response.json(
		{
			error: "internal_error",
			message: "unexpected server error",
		},
		{ status: 500 },
	);
}

function mapCoordinatorRpcError(error: unknown): unknown {
	if (!(error instanceof SyncCoordinatorApplicationError)) return error;
	if (error.code === "sync_paused") {
		return apiError(
			503,
			"sync_paused",
			"vault sync is temporarily paused for repair",
		);
	}
	return apiError(
		rpcErrorStatus(error.code),
		rpcPublicCode(error.code),
		rpcErrorMessage(error),
	);
}

function rpcErrorMessage(error: SyncCoordinatorApplicationError): string {
	if (typeof error.details.message === "string") return error.details.message;
	switch (error.code) {
		case "not_found":
			return "requested version was not found";
		case "stale_revision":
			return `expected base revision ${String(error.details.expectedBaseRevision)} but received ${String(error.details.receivedBaseRevision)}`;
		default:
			return "request failed";
	}
}

function rpcErrorStatus(code: string): 400 | 403 | 404 | 409 | 413 {
	switch (code) {
		case "bad_request":
			return 400;
		case "forbidden":
			return 403;
		case "not_found":
			return 404;
		case "file_too_large":
		case "quota_exceeded":
			return 413;
		default:
			return 409;
	}
}

function rpcPublicCode(code: string): string {
	switch (code) {
		case "blob_already_live":
		case "blob_size_changed":
			return "conflict";
		default:
			return code;
	}
}
