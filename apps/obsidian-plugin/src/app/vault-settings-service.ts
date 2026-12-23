import { OrganizationApiUnavailableError, RemoteVaultClient } from "@synch/sync-client/remote";
import { ContextRequestCache } from "./context-request-cache";
import { defaultHttpClient } from "../adapters/http";

interface VaultSettingsServiceDeps {
  getRemoteVaultId(): string | null;
  getApiBaseUrl(): string;
  hasAuthenticatedSession(): boolean;
  getAuthSessionToken(): string;
  refreshUi(): void;
}

interface VaultSettingsSnapshot {
  vaultName: string;
  organizationId: string;
  role: string | null;
  apiUnavailable: boolean;
}

export class SynchVaultSettingsService {
  private readonly client = new RemoteVaultClient(defaultHttpClient);
  private settings: VaultSettingsSnapshot | null = null;
  private readonly cache = new ContextRequestCache({
    getContextKey: () =>
      JSON.stringify([
        this.deps.getApiBaseUrl(),
        this.deps.getAuthSessionToken(),
        this.deps.hasAuthenticatedSession(),
        this.deps.getRemoteVaultId(),
      ]),
    intervalMs: 30_000,
    onInvalidate: () => {
      this.settings = null;
    },
    onSettled: () => this.deps.refreshUi(),
  });

  constructor(private readonly deps: VaultSettingsServiceDeps) {}

  clear(): void {
    this.cache.invalidate();
  }

  getVaultName(): string | undefined {
    return this.cache.isFresh() ? this.settings?.vaultName : undefined;
  }

  getOrganizationId(): string | undefined {
    this.cache.syncContext();
    return this.settings?.organizationId;
  }

  getOrganizationRole(): string | null {
    this.cache.syncContext();
    return this.settings?.role ?? null;
  }

  isOrganizationRoleApiUnavailable(): boolean {
    this.cache.syncContext();
    return this.settings?.apiUnavailable ?? false;
  }

  async ensureVaultSettings(): Promise<void> {
    this.cache.syncContext();
    const vaultId = this.deps.getRemoteVaultId();
    if (!this.deps.hasAuthenticatedSession() || !vaultId) return;
    await this.cache.run(
      () => this.loadSettings(vaultId),
      (settings) => {
        this.settings = settings;
      },
      () => {
        this.settings = null;
      },
    );
  }

  // This lookup is for settings only. The vault list cannot authorize sync.
  private async loadSettings(vaultId: string): Promise<VaultSettingsSnapshot | null> {
    const base = this.deps.getApiBaseUrl();
    const token = this.deps.getAuthSessionToken();
    let apiUnavailable = false;
    const [{ vaults }, organizations] = await Promise.all([
      this.client.listRemoteVaults(base, token),
      this.client.listOrganizations(base, token).catch((error: unknown) => {
        if (!(error instanceof OrganizationApiUnavailableError)) throw error;
        apiUnavailable = true;
        return [];
      }),
    ]);
    const vault = vaults.find(({ id }) => id === vaultId);
    if (!vault || (!apiUnavailable && !vault.organizationId)) return null;
    return {
      vaultName: vault.name,
      organizationId: vault.organizationId,
      role: organizations.find(({ id }) => id === vault.organizationId)?.role ?? null,
      apiUnavailable,
    };
  }
}
