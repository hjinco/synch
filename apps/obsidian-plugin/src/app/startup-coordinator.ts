import type { AuthManager } from "@synch/sync-client/auth";
import type { SyncTokenManager } from "@synch/sync-client/remote";
import type { SynchReadinessCoordinator } from "./readiness-coordinator";
import type { SyncController } from "./sync-controller";

interface StartupCoordinatorDeps {
  signal: AbortSignal;
  auth: Pick<AuthManager, "initialize" | "getReadiness">;
  tokens: Pick<SyncTokenManager, "prefetchToken">;
  sync: Pick<SyncController, "handleStartupTokenError" | "markOffline">;
  readiness: Pick<
    SynchReadinessCoordinator,
    "connectionSignal" | "ensureAutoSyncState" | "queueAutoSyncResume"
  >;
  canStartSync(): boolean;
  notifyError(error: unknown): void;
  refreshUi(): void;
}

/** Coordinates the first login check and file index before handing off to normal readiness. */
export class SynchStartupCoordinator {
  private pending: Promise<void> | null = null;
  private layoutLoaded = false;
  private onlineDuringStartup = false;

  constructor(private readonly deps: StartupCoordinatorDeps) {}

  get isPending(): boolean {
    return this.pending !== null;
  }

  start(layoutReady: Promise<void>, localVaultId?: string): void {
    const { signal } = this.deps;
    if (signal.aborted) return;
    const stopped = new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.pending = Promise.race([this.prepare(layoutReady, localVaultId), stopped])
      .catch((error) => {
        // Keep settings available if startup or local cleanup fails.
        if (!signal.aborted) this.deps.notifyError(error);
      })
      .finally(() => {
        this.pending = null;
        if (!signal.aborted) this.deps.refreshUi();
      });
  }

  async waitForStartup(): Promise<boolean> {
    await this.pending;
    return this.layoutLoaded && !this.deps.signal.aborted;
  }

  queueAutoSyncResume(): void {
    if (this.isPending) {
      this.onlineDuringStartup = true;
      return;
    }
    this.deps.readiness.queueAutoSyncResume();
  }

  async startInitialSync(): Promise<void> {
    // A failed request already determined readiness. Only retry on a new
    // connectivity event (including one during layout) or explicit sync.
    const { auth, sync, readiness } = this.deps;
    if (
      this.deps.canStartSync() &&
      !this.onlineDuringStartup &&
      auth.getReadiness().state === "pending_network"
    ) {
      sync.markOffline();
      return;
    }
    await readiness.ensureAutoSyncState();
  }

  private async prepare(layoutReady: Promise<void>, localVaultId?: string): Promise<void> {
    const { auth, readiness, tokens, sync } = this.deps;
    const connection = readiness.connectionSignal;
    const verifySession =
      localVaultId && this.deps.canStartSync()
        ? () => tokens.prefetchToken(localVaultId)
        : undefined;
    // An unexpected authentication error must not let manual sync bypass the file index.
    const [layout, authentication] = await Promise.allSettled([
      layoutReady,
      auth.initialize(verifySession, connection),
    ]);
    if (layout.status === "rejected") throw layout.reason;
    this.layoutLoaded = true;
    if (this.deps.signal.aborted || connection.aborted) return;
    if (authentication.status === "rejected") throw authentication.reason;

    // Only act on a denial after layout and independent confirmation of the same account.
    if (authentication.value.kind === "fallback_verified") {
      await sync.handleStartupTokenError(authentication.value.verificationError);
    }
  }
}
