import type { VaultService } from "../../vault";
import { SyncAccessApplicationError } from "./errors";
import type { SyncPauseState } from "../../../engine";
import type {
  VerifiedClaims,
  IssueSyncToken,
  SyncTokenClaims,
  SyncTokenCodec,
  SyncTokenIssueInput,
  SyncTokenIssueResponse,
  VerifySyncToken,
} from "./token";
import { DEFAULT_SYNC_TOKEN_TTL_SECONDS, SOCKET_AUTH_SECONDS } from "./token-policy";

// TODO: Remove this field when metadata.json no longer supports plugin
// releases that still validate syncFormatVersion.
const CURRENT_SYNC_FORMAT_VERSION = 2;

type IssueDependencies = {
  vault: Pick<VaultService, "getAccessibleVault">;
  signer: Pick<SyncTokenCodec, "signSyncToken">;
  pause: {
    readSyncPause(vaultId: string): Promise<SyncPauseState | null>;
    resumeSync?(vaultId: string): Promise<void>;
  };
  ttlSeconds?: number;
  readAccess?: (userId: string, vaultId: string) => Promise<number>;
};

export class IssueSyncTokenService implements IssueSyncToken {
  constructor(private readonly deps: IssueDependencies) {}

  async issueSyncToken(input: SyncTokenIssueInput): Promise<SyncTokenIssueResponse> {
    // Anchor both deadlines before any access reads or coordinator calls.
    const now = Math.floor(Date.now() / 1000);
    const sessionEnd = Math.floor(input.sessionExpiresAt / 1000);
    const socketExp = Math.min(sessionEnd, now + SOCKET_AUTH_SECONDS);
    const exp = Math.min(socketExp, now + (this.deps.ttlSeconds ?? DEFAULT_SYNC_TOKEN_TTL_SECONDS));
    const vault = await this.deps.vault.getAccessibleVault(input.userId, input.vaultId);
    if (!vault) {
      throw new SyncAccessApplicationError("vault_access_denied");
    }

    // Verify live membership/subscription access before changing vault state.
    const accessVersion = await this.deps.readAccess?.(input.userId, input.vaultId);
    let syncPause = await this.deps.pause.readSyncPause(vault.id);
    if (syncPause && input.resumeSync && this.deps.pause.resumeSync) {
      await this.deps.pause.resumeSync(vault.id);
      syncPause = await this.deps.pause.readSyncPause(vault.id);
    }
    if (syncPause) {
      throw new SyncAccessApplicationError("sync_paused");
    }

    if (exp <= Date.now() / 1000) throw new SyncAccessApplicationError("expired_token");
    const claims = {
      ...(accessVersion === undefined ? {} : { accessVersion }),
      sub: input.userId,
      sid: input.sessionId,
      socketExp,
      vaultId: input.vaultId,
      localVaultId: input.localVaultId,
      displayName: input.displayName.trim(),
      scope: "vault:sync" as const,
      iat: now,
      exp,
    };
    const token = await this.deps.signer.signSyncToken(claims);

    return {
      token,
      expiresAt: claims.exp,
      vaultId: claims.vaultId,
      localVaultId: claims.localVaultId,
      syncFormatVersion: CURRENT_SYNC_FORMAT_VERSION,
    };
  }
}

// The verifier checks scope before forwarding the identity to the coordinator.

function hasSyncScope(claims: VerifiedClaims): claims is SyncTokenClaims {
  return claims.scope === "vault:sync";
}

export class VerifySyncTokenService implements VerifySyncToken {
  constructor(
    private readonly syncTokenCodec: Pick<SyncTokenCodec, "verifySyncToken">,
    private readonly accessVerifier?: (claims: SyncTokenClaims, token: string) => Promise<unknown>,
  ) {}

  async verifySyncToken(
    token: string | null | undefined,
    expectedVaultId?: string,
  ): Promise<SyncTokenClaims> {
    if (!token) {
      throw new SyncAccessApplicationError("missing_token");
    }

    const claims = await this.syncTokenCodec.verifySyncToken(token);
    if (!hasSyncScope(claims)) {
      throw new SyncAccessApplicationError("invalid_scope");
    }
    if (expectedVaultId && claims.vaultId !== expectedVaultId) {
      throw new SyncAccessApplicationError("vault_mismatch");
    }
    await this.accessVerifier?.(claims, token);
    return claims;
  }
}
