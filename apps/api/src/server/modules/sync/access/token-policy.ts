import { trimmedUuid } from "../../../platform/uuid";

export type SyncTokenClaimValues = {
  accessVersion?: number;
  sub: string;
  sid: string;
  socketExp: number;
  vaultId: string;
  localVaultId: string;
  displayName: string;
  scope: "vault:sync";
  iat: number;
  exp: number;
};

/** Default lifetime for short-lived sync tokens; configurable via env. */
export const DEFAULT_SYNC_TOKEN_TTL_SECONDS = 120;
// Measured from issuance so reconnecting with the same token cannot extend it.
export const SOCKET_AUTH_SECONDS = 15 * 60;

/** JWT decoding and error translation remain in the Jose adapter. */
export function parseSyncTokenClaimValues(value: unknown): SyncTokenClaimValues | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const claims = value as Record<string, unknown>;
  if (
    typeof claims.sub !== "string" ||
    typeof claims.sid !== "string" ||
    !claims.sid.trim() ||
    typeof claims.socketExp !== "number" ||
    !Number.isSafeInteger(claims.socketExp) ||
    claims.scope !== "vault:sync" ||
    typeof claims.iat !== "number" ||
    typeof claims.exp !== "number" ||
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp) ||
    claims.socketExp <= claims.iat ||
    claims.socketExp > claims.iat + SOCKET_AUTH_SECONDS ||
    claims.exp > claims.socketExp
  ) {
    return null;
  }

  const sub = claims.sub.trim();
  const vaultId = trimmedUuid.safeParse(claims.vaultId);
  const localVaultId = trimmedUuid.safeParse(claims.localVaultId);
  if (!sub || !vaultId.success || !localVaultId.success) {
    return null;
  }

  if (
    claims.accessVersion !== undefined &&
    (typeof claims.accessVersion !== "number" ||
      !Number.isSafeInteger(claims.accessVersion) ||
      claims.accessVersion < 1)
  )
    return null;
  return {
    ...(claims.accessVersion === undefined ? {} : { accessVersion: claims.accessVersion }),
    sub,
    sid: claims.sid,
    socketExp: claims.socketExp,
    vaultId: vaultId.data,
    localVaultId: localVaultId.data,
    displayName: typeof claims.displayName === "string" ? claims.displayName.trim() : "",
    scope: "vault:sync",
    iat: claims.iat,
    exp: claims.exp,
  };
}
