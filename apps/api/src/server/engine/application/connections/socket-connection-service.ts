import { sameSocketAuthorization } from "../../domain/access/socket-policy";
import { StaleSocketSessionError } from "../errors";
import type { SyncTokenVerifier } from "../ports/token-verifier";
import type { SocketSession } from "../ports/session";
import type { HealthService } from "../maintenance/health-service";

export interface VaultInitializer {
  ensureVaultState(vaultId: string): Promise<void>;
}

export class SocketConnectionService {
  private readonly preparedExpiry = new WeakMap<SocketSession, number>();

  constructor(
    private readonly now: () => number,
    private readonly syncTokenService: SyncTokenVerifier,
    private readonly vaultInitializer: VaultInitializer,
    private readonly healthService: Pick<HealthService, "scheduleSummaryFlush">,
    private readonly assertCurrentAccess?: (session: SocketSession) => void,
  ) {}

  /** Recheck synchronously immediately before acceptance, without yielding to a revocation. */
  assertSessionAccess(session: SocketSession): void {
    const expiresAt = this.preparedExpiry.get(session) ?? 0;
    if (expiresAt <= this.now()) {
      throw new StaleSocketSessionError();
    }
    this.assertCurrentAccess?.(session);
    this.preparedExpiry.delete(session);
  }

  async prepareRenewal(session: SocketSession, token: string): Promise<SocketSession> {
    const claims = await this.syncTokenService.verifySyncToken(token, session.vaultId);
    if (!sameSocketAuthorization(session, { ...claims, userId: claims.sub })) {
      throw new StaleSocketSessionError();
    }
    return this.prepare({ ...session, authExpiresAt: claims.socketExp * 1000 }, claims.exp);
  }

  /**
   * Completes an accepted socket while it is registered with the gateway.
   * Both the Durable Object and Bun upgrade paths must call this so the
   * health summary observes the new connection.
   */
  async completeSocketOpen(): Promise<void> {
    await this.healthService.scheduleSummaryFlush();
  }

  /**
   * The verify-token / ensure-vault-state work that must happen before a
   * socket is accepted, split out from the accept step itself so a runtime
   * that can't smuggle a WebSocket through a `Response` (i.e. anything but
   * a Durable Object) can run this, do its own raw upgrade, then call
   * `completeSocketOpen()`.
   */
  async prepareSocketSession(
    token: string | null | undefined,
    vaultId: string,
  ): Promise<SocketSession> {
    const claims = await this.syncTokenService.verifySyncToken(token, vaultId);
    await this.vaultInitializer.ensureVaultState(claims.vaultId);
    const session = {
      helloPending: true,
      ...(claims.accessVersion === undefined ? {} : { accessVersion: claims.accessVersion }),
      userId: claims.sub,
      sid: claims.sid,
      authExpiresAt: claims.socketExp * 1000,
      localVaultId: claims.localVaultId,
      vaultId: claims.vaultId,
      displayName: claims.displayName,
      wantsStorageStatus: false,
      wantsPresence: false,
      presenceEntryId: null,
      presenceWatchEntryIds: [],
    };
    return this.prepare(session, claims.exp);
  }

  private prepare(session: SocketSession, exp: number): SocketSession {
    this.preparedExpiry.set(session, Math.min(session.authExpiresAt, exp * 1000));
    return session;
  }
}
