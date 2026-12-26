import type {
	StorageStatusSnapshot,
	SyncPauseState,
	SyncRepairResult,
	VaultAccessDecision,
	VerifiedVaultAccess,
} from "../../engine";
import { BLOB_SIZE_HEADER } from "../../platform/http/blob-size";
import { SharingError } from "../sharing";
import type { SubscriptionPlanPolicy } from "../subscription";
import { SyncAccessApplicationError } from "./access/errors";
import type { SyncTokenClaims } from "./access/token";

export type CoordinatorStub = {
	authorizeSyncAccess?(
		input: VerifiedVaultAccess,
	): Promise<VaultAccessDecision>;
	fetch(request: Request): Promise<Response>;
};

/**
 * Structural, not `DurableObjectStub`-typed: on Cloudflare this is a real DO
 * namespace binding; Bun supplies the same fetch and typed authorization RPC.
 * Fetch-only transports can use the authenticated internal HTTP endpoint.
 */
export type CoordinatorNamespace = {
	getByName(name: string): CoordinatorStub;
};

export class CoordinatorClient {
	constructor(private readonly namespace: CoordinatorNamespace) {}

	fetch(vaultId: string, request: Request): Promise<Response> {
		return this.namespace.getByName(vaultId).fetch(request);
	}

	upload(vaultId: string, request: Request): Promise<Response> {
		return this.fetch(vaultId, request);
	}

	private async request(vaultId: string, path: string, init?: RequestInit): Promise<Response> {
		const url = `https://internal/internal/v1/vaults/${encodeURIComponent(vaultId)}/${path}`;
		return this.fetch(vaultId, new Request(url, init));
	}

	setSyncPause(vaultId: string, reason: string | null) {
		return this.request(vaultId, reason === null ? "sync-resume" : "sync-pause", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ reason }),
		});
	}

	async resumeSync(vaultId: string): Promise<{ syncPause: SyncPauseState | null }> {
		const response = await this.request(vaultId, "sync-resume-client", { method: "POST" });
		if (response.status === 409 || response.status === 503) throw new SyncAccessApplicationError("sync_paused");
		if (!response.ok) throw new Error(`failed to resume sync: ${response.status}`);
		return response.json<{ syncPause: SyncPauseState | null }>();
	}

	async refreshSharingAccess(vaultId: string): Promise<void> {
		const result = await this.request(vaultId, "sharing-refresh", { method: "POST" });
		if (!result.ok) throw new Error("Unable to apply sharing access changes");
	}

	async authorizeSync(
		vaultId: string,
		token: string,
		claims: SyncTokenClaims,
	): Promise<void> {
		const stub = this.namespace.getByName(vaultId);
		if (stub.authorizeSyncAccess) {
			// Signature, expiry and vault binding have already been checked by VerifySyncTokenService.
			// The coordinator remains the single owner of live authorization and invalidation.
			let result: VaultAccessDecision;
			try {
				result = await stub.authorizeSyncAccess({
					vaultId,
					userId: claims.sub,
					accessVersion: claims.accessVersion ?? 1,
				});
			} catch {
				throw new SharingError(
					503,
					"access_unavailable",
					"Vault access could not be verified",
				);
			}
			if (!result.ok)
				throw new SharingError(result.status, result.code, result.message);
			return;
		}
		// Fetch-only transports retain the fully authenticated internal HTTP route.
		const result = await this.request(vaultId, "authorize", {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
		});
		if (!result.ok) {
			const body = (await result.json().catch(() => null)) as {
				error?: string;
				message?: string;
			} | null;
			throw new SharingError(
				result.status >= 500 ? 503 : 403,
				body?.error ?? "access_unavailable",
				body?.message ?? "Vault access could not be verified",
			);
		}
	}

	async readStorageStatus(vaultId: string): Promise<StorageStatusSnapshot> {
		const response = await this.request(vaultId, "storage");
		if (!response.ok) throw new Error(`failed to read storage status: ${response.status}`);
		return response.json<StorageStatusSnapshot>();
	}

	async readSyncPause(vaultId: string): Promise<SyncPauseState | null> {
		const response = await this.request(vaultId, "sync-state");
		if (!response.ok) throw new Error(`failed to read sync state for vault ${vaultId}: ${response.status}`);
		const body = await response.json<{ syncPause: SyncPauseState | null }>();
		return body.syncPause;
	}

	async repairSyncState(vaultId: string): Promise<SyncRepairResult> {
		const response = await this.request(vaultId, "sync-repair", { method: "POST" });
		if (!response.ok) throw new Error(`failed to repair sync state for vault ${vaultId}: ${response.status}`);
		return response.json<SyncRepairResult>();
	}

	stageBlob(vaultId: string, blobId: string, sizeBytes: number, authorization?: string | null) {
		const headers = new Headers({ [BLOB_SIZE_HEADER]: String(sizeBytes) });
		if (authorization) headers.set("authorization", authorization);
		return this.request(vaultId, `blobs/${encodeURIComponent(blobId)}/stage`, { method: "PUT", headers });
	}

	async canReadBlob(vaultId: string, blobId: string, authorization?: string) {
		const result = await this.request(vaultId, "blobs/" + encodeURIComponent(blobId), {
			headers: authorization ? { authorization } : undefined,
		});
		if (result.status === 401) throw new SyncAccessApplicationError("invalid_token");
		if (result.status === 403) throw new SyncAccessApplicationError("vault_access_denied");
		if (result.status === 404) return false;
		if (result.status === 503) throw new SyncAccessApplicationError("sync_paused");
		if (!result.ok) throw new Error("failed to check blob availability: " + result.status);
		return true;
	}

	abortStagedBlob(vaultId: string, blobId: string, authorization?: string | null) {
		return this.request(vaultId, `blobs/${encodeURIComponent(blobId)}/stage`, {
			method: "DELETE",
			headers: authorization ? { authorization } : undefined,
		});
	}

	applyVaultPolicy(vaultId: string, limits: SubscriptionPlanPolicy["limits"]) {
		const { storageLimitBytes, versionHistoryRetentionDays } = limits;
		return this.request(vaultId, "policy", {
			method: "PUT",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ limits: { storageLimitBytes, versionHistoryRetentionDays } }),
		});
	}

	purgeVault(vaultId: string) {
		return this.request(vaultId, "purge", { method: "POST" });
	}
}
