import type {
  SyncAccessRevocation,
  SyncAccessSnapshot,
  VaultAccessDecision,
  VerifiedVaultAccess,
} from "../../domain/access/decisions";
import { VaultAccessError } from "../errors";
import type { VaultConnections } from "../ports/session";
import type { SyncAccessStore } from "../ports/access-store";
import { reconcileSharing, sharingDenial } from "../../domain/access/decisions";

/** D1 is read only when an access change or subscription webhook reaches this vault. */
export class CoordinatorSyncAccessService {
  private revocations: Map<string, SyncAccessRevocation> | undefined;
  private nextExpiry = Infinity;
  private refreshTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly now: () => number,
    private readonly store: SyncAccessStore,
    private readonly sockets: Pick<VaultConnections, "listSocketSessions">,
    private readonly readSnapshot: (vaultId: string) => Promise<SyncAccessSnapshot>,
    private readonly authorizationLifetimeMs: number,
    private readonly isSyncPaused: () => boolean,
  ) {}

  /** Synchronous so socket acceptance can recheck without yielding to a revocation. */
  require(input: VerifiedVaultAccess): void {
    const now = this.now();
    const denial = sharingDenial(this.load(now), input.userId, input.accessVersion, now);
    if (denial) throw new VaultAccessError(403, denial.code, denial.message);
    if (this.isSyncPaused()) {
      throw new VaultAccessError(503, "sync_paused", "vault sync is temporarily paused for repair");
    }
  }

  authorizeVerified(input: VerifiedVaultAccess): VaultAccessDecision {
    try {
      this.require(input);
      return { ok: true };
    } catch (error) {
      if (error instanceof VaultAccessError) {
        return {
          ok: false,
          status: error.status,
          code: error.code,
          message: error.message,
        };
      }
      return {
        ok: false,
        status: 503,
        code: "access_unavailable",
        message: "Vault access could not be verified",
      };
    }
  }

  refresh(vaultId: string): Promise<void> {
    // Serialize refreshes so a slower, older D1 read cannot undo a newer change.
    const refresh = this.refreshTail
      .catch(() => {})
      .then(async () => {
        const snapshot = await this.readSnapshot(vaultId);
        const now = this.now();
        const changes = reconcileSharing(
          this.load(now),
          snapshot,
          now + this.authorizationLifetimeMs,
        );
        try {
          for (const record of changes.writes) this.store.writeRevocation(record);
          if (changes.remove) this.store.deleteRevocation(changes.remove);
        } finally {
          // Enforce even partially persisted revocations on idle sockets.
          // Cloudflare can answer heartbeats without running require().
          this.revocations = undefined;
          this.closeDeniedSockets(this.now());
        }
      });
    this.refreshTail = refresh;
    return refresh;
  }

  private load(now: number): Map<string, SyncAccessRevocation> {
    if (!this.revocations) {
      this.revocations = new Map(this.store.readRevocations().map((entry) => [entry.key, entry]));
      this.nextExpiry = this.earliestExpiry();
    }
    if (this.nextExpiry > now) return this.revocations;
    // No alarm or polling: expired blocks are discarded on the next access.
    this.store.prune(now);
    for (const [key, entry] of this.revocations) {
      if (entry.expiresAt <= now) this.revocations.delete(key);
    }
    this.nextExpiry = this.earliestExpiry();
    return this.revocations;
  }

  private earliestExpiry(): number {
    return Math.min(...[...(this.revocations?.values() ?? [])].map((entry) => entry.expiresAt));
  }

  private closeDeniedSockets(now: number): void {
    const records = this.load(now);
    for (const { close, session } of this.sockets.listSocketSessions()) {
      if (sharingDenial(records, session.userId, session.accessVersion ?? 1, now)) {
        close(1012, "vault access changed; reconnect");
      }
    }
  }
}
