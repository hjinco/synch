import { trimmedUuid } from "../../../platform/uuid";

export type SyncTokenClaimValues = {
	accessVersion?: number;
	sub: string;
	vaultId: string;
	localVaultId: string;
	displayName: string;
	scope: "vault:sync";
	iat: number;
	exp: number;
};

/** Default lifetime for short-lived sync tokens; configurable via env. */
export const DEFAULT_SYNC_TOKEN_TTL_SECONDS = 120;

/** JWT decoding and error translation remain in the Jose adapter. */
export function parseSyncTokenClaimValues(value: unknown): SyncTokenClaimValues | null {
	if (!value || typeof value !== "object") {
		return null;
	}

	const claims = value as Record<string, unknown>;
	if (
		typeof claims.sub !== "string" ||
		claims.scope !== "vault:sync" ||
		typeof claims.iat !== "number" ||
		typeof claims.exp !== "number" ||
		!Number.isInteger(claims.iat) ||
		!Number.isInteger(claims.exp)
	) {
		return null;
	}

	const sub = claims.sub.trim();
	const vaultId = trimmedUuid.safeParse(claims.vaultId);
	const localVaultId = trimmedUuid.safeParse(claims.localVaultId);
	if (!sub || !vaultId.success || !localVaultId.success) {
		return null;
	}

	if (claims.accessVersion !== undefined && (typeof claims.accessVersion !== "number" || !Number.isSafeInteger(claims.accessVersion) || claims.accessVersion < 1)) return null;
	return {
		...(claims.accessVersion === undefined ? {} : { accessVersion: claims.accessVersion }),
		sub,
		vaultId: vaultId.data,
		localVaultId: localVaultId.data,
		displayName: typeof claims.displayName === "string" ? claims.displayName.trim() : "",
		scope: "vault:sync",
		iat: claims.iat,
		exp: claims.exp,
	};
}
