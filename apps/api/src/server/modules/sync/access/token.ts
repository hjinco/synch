import type { SyncTokenClaimValues } from "./token-policy";

export type SyncTokenClaims = SyncTokenClaimValues;

export type SyncTokenIssueInput = {
  userId: string;
  sessionId: string;
  sessionExpiresAt: number;
  vaultId: string;
  localVaultId: string;
  displayName: string;
  /** Only set for an explicit user restart, never automatic token refresh. */
  resumeSync?: boolean;
};

export type SyncTokenIssueResponse = {
  token: string;
  expiresAt: number;
  vaultId: string;
  localVaultId: string;
  // Keep this compatibility field until the minimum supported plugin version
  // is raised in a coordinated API/plugin release.
  syncFormatVersion: number;
};

export const SYNC_WEBSOCKET_PROTOCOL = "synch.v1";
export const SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX = "synch.auth.";

/** Parses only the bearer value; HTTP header access belongs to adapters. */
export function parseBearerToken(authorization: string | null | undefined): string | null {
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }

  const token = authorization.slice("Bearer ".length);
  return token || null;
}

export type VerifiedClaims = Omit<SyncTokenClaims, "scope"> & { scope: string };

export interface SyncTokenCodec {
  signSyncToken(claims: SyncTokenClaims): Promise<string>;
  verifySyncToken(token: string): Promise<VerifiedClaims>;
}

export interface IssueSyncToken {
  issueSyncToken(input: SyncTokenIssueInput): Promise<SyncTokenIssueResponse>;
}

export interface VerifySyncToken {
  verifySyncToken(
    token: string | null | undefined,
    expectedVaultId?: string,
  ): Promise<SyncTokenClaims>;
}
