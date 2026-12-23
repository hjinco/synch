import { createPasswordWrappedRemoteVaultKey } from "@synch/vault-crypto";
import {
  OrganizationApiUnavailableError,
  type SharingOrganizationSummary,
} from "../sharing/client";
import { RemoteVaultClient } from "./client";
import {
  type BootstrapRemoteVaultInput,
  type CreateRemoteVaultInput,
  validateCreateInput,
} from "./input";
import { findPasswordWrapper, unwrapRemoteVaultKey } from "./keys";
import type {
  RemoteVaultBootstrapResponse,
  RemoteVaultRecord,
  RemoteVaultSession,
  RemoteVaultSessionSummary,
  StoredRemoteVaultKeySecret,
} from "./types";

// Vault state for UI display. Label formatting lives in the host app layer.
export type RemoteVaultStatus =
  | { state: "loaded"; label: string }
  | { state: "stored_inactive" }
  | { state: "not_configured" };

// Vault events that require user notification. Message formatting lives in the
// host app layer.
export type RemoteVaultNoticeEvent =
  | { type: "disconnected"; label: string }
  | { type: "created_connected"; label: string }
  | { type: "connected"; label: string };

export interface RemoteVaultManagerDeps {
  getApiBaseUrl: () => string;
  getAuthSessionToken: () => string;
  hasAuthenticatedSession: () => boolean;
  getStoredRemoteVaultId: () => string | null;
  getCachedVaultName?: () => string | undefined;
  getStoredRemoteVaultKeySecret: () => StoredRemoteVaultKeySecret | null;
  saveStoredRemoteVaultKeySecret: (vault: StoredRemoteVaultKeySecret | null) => Promise<void>;
  refreshUi: () => void;
  notify: (event: RemoteVaultNoticeEvent) => void;
  remoteVaultClient: RemoteVaultClient;
}

export class RemoteVaultManager {
  private readonly remoteVaultClient: RemoteVaultClient;
  private session: RemoteVaultSession | null = null;

  constructor(private readonly deps: RemoteVaultManagerDeps) {
    this.remoteVaultClient = deps.remoteVaultClient;
  }

  getRemoteVaultStatus(): RemoteVaultStatus {
    if (this.session) {
      return {
        state: "loaded",
        label: this.session.summary.vaultName ?? this.session.summary.vaultId,
      };
    }

    const storedVaultId = this.deps.getStoredRemoteVaultId();
    if (storedVaultId && this.deps.getStoredRemoteVaultKeySecret()) {
      return { state: "stored_inactive" };
    }

    return { state: "not_configured" };
  }

  getActiveSession(): RemoteVaultSession | null {
    return this.session;
  }

  getRemoteVaultId(): string | null {
    return this.session?.summary.vaultId ?? null;
  }

  hasConnectedRemoteVault(): boolean {
    return (
      this.session !== null ||
      (this.deps.getStoredRemoteVaultId() !== null &&
        this.deps.getStoredRemoteVaultKeySecret() !== null)
    );
  }

  clearSession(): void {
    this.session = null;
    this.deps.refreshUi();
  }

  async disconnectRemoteVault(options: { notify?: boolean } = {}): Promise<void> {
    const label =
      this.deps.getCachedVaultName?.() ??
      this.session?.summary.vaultName ??
      this.getRemoteVaultId() ??
      this.deps.getStoredRemoteVaultId();
    this.session = null;
    await this.deps.saveStoredRemoteVaultKeySecret(null);
    this.deps.refreshUi();

    if (label && options.notify !== false) {
      this.deps.notify({ type: "disconnected", label });
    }
  }

  // Restore local scan state only. The server checks access when issuing a sync token.
  restoreStoredSessionIfNeeded(): void {
    if (this.session || !this.deps.hasAuthenticatedSession()) return;

    const vaultId = this.deps.getStoredRemoteVaultId();
    const storedKey = this.deps.getStoredRemoteVaultKeySecret();
    if (!vaultId || !storedKey) return;

    this.session = { summary: { vaultId }, remoteVaultKey: storedKey.remoteVaultKey };
    this.deps.refreshUi();
  }

  async listRemoteVaults(): Promise<RemoteVaultRecord[]> {
    this.ensureAuthenticated();

    const listed = await this.remoteVaultClient.listRemoteVaults(
      this.deps.getApiBaseUrl(),
      this.deps.getAuthSessionToken(),
    );

    return listed.vaults;
  }

  async listCreatableOrganizations(): Promise<SharingOrganizationSummary[]> {
    this.ensureAuthenticated();
    try {
      return (
        await this.remoteVaultClient.listOrganizations(
          this.deps.getApiBaseUrl(),
          this.deps.getAuthSessionToken(),
        )
      ).filter((org) => org.role === "owner" || org.role === "admin");
    } catch (error) {
      // Older servers choose the user's default organization when none is sent.
      if (error instanceof OrganizationApiUnavailableError) return [];
      throw error;
    }
  }

  async createRemoteVault(input: CreateRemoteVaultInput): Promise<RemoteVaultSessionSummary> {
    this.ensureAuthenticated();
    validateCreateInput(input);

    const wrapper = await createPasswordWrappedRemoteVaultKey(input.password);
    const { vault } = await this.remoteVaultClient.createRemoteVault(
      this.deps.getApiBaseUrl(),
      this.deps.getAuthSessionToken(),
      {
        name: input.name.trim(),
        ...(input.organizationId ? { organizationId: input.organizationId } : {}),
        initialWrapper: {
          kind: "password",
          envelope: wrapper.envelope,
        },
      },
    );

    const bootstrap = await this.fetchBootstrap(vault.id);
    await this.loadBootstrapRemoteVaultSession(bootstrap, input.password);

    return this.reportConnection("created_connected");
  }

  async bootstrapRemoteVault(
    input: BootstrapRemoteVaultInput,
    beforeActivate?: () => Promise<void>,
  ): Promise<RemoteVaultSessionSummary> {
    this.ensureAuthenticated();

    const vaultId = input.vaultId.trim();
    if (!vaultId) {
      throw new Error("Vault selection is required.");
    }

    const password = input.password;
    if (!password) {
      throw new Error("Password is required.");
    }

    const bootstrap = await this.fetchBootstrap(vaultId);
    await this.loadBootstrapRemoteVaultSession(bootstrap, password, beforeActivate);

    return this.reportConnection("connected");
  }

  async connectRemoteVaultWithKey(
    input: { vaultId: string; remoteVaultKey: Uint8Array },
    beforeActivate?: () => Promise<void>,
  ): Promise<RemoteVaultSessionSummary> {
    this.ensureAuthenticated();

    const vaultId = input.vaultId.trim();
    if (!vaultId) {
      throw new Error("Vault selection is required.");
    }

    if (input.remoteVaultKey.byteLength !== 32) {
      throw new Error("Vault key must be 32 bytes.");
    }

    const bootstrap = await this.fetchBootstrap(vaultId);
    const remoteVaultKey = new Uint8Array(input.remoteVaultKey);
    await this.activateBootstrapSession(bootstrap, remoteVaultKey, beforeActivate);

    return this.reportConnection("connected");
  }

  private fetchBootstrap(vaultId: string) {
    return this.remoteVaultClient.getRemoteVaultBootstrap(
      this.deps.getApiBaseUrl(),
      this.deps.getAuthSessionToken(),
      vaultId,
    );
  }

  private async loadBootstrapRemoteVaultSession(
    bootstrap: RemoteVaultBootstrapResponse,
    password: string,
    beforeActivate?: () => Promise<void>,
  ): Promise<void> {
    const wrapper = findPasswordWrapper(bootstrap.wrappers);
    const remoteVaultKey = await unwrapRemoteVaultKey(password, wrapper.envelope, {
      vaultId: bootstrap.vault.id,
      userId: wrapper.userId ?? "",
    });
    await this.activateBootstrapSession(bootstrap, remoteVaultKey, beforeActivate);
  }

  private async activateBootstrapSession(
    bootstrap: RemoteVaultBootstrapResponse,
    remoteVaultKey: Uint8Array,
    beforeActivate?: () => Promise<void>,
  ): Promise<void> {
    // Network and password derivation may take time. Let the host revalidate
    // local-vault safety and account identity before storing a key or syncing.
    try {
      await beforeActivate?.();
    } catch (error) {
      remoteVaultKey.fill(0);
      throw error;
    }
    this.session = { summary: sessionSummary(bootstrap.vault), remoteVaultKey };
    await this.deps.saveStoredRemoteVaultKeySecret({ remoteVaultKey });
    this.deps.refreshUi();
  }

  private ensureAuthenticated(): void {
    if (!this.deps.hasAuthenticatedSession()) {
      throw new Error("Sign in before managing a vault.");
    }
  }

  private reportConnection(type: "created_connected" | "connected"): RemoteVaultSessionSummary {
    if (this.session?.summary.vaultName === undefined)
      throw new Error("Vault session is not loaded.");

    const { summary } = this.session;
    this.deps.notify({ type, label: summary.vaultName });
    return summary;
  }
}

function sessionSummary(vault: RemoteVaultRecord): RemoteVaultSessionSummary {
  return {
    vaultId: vault.id,
    organizationId: vault.organizationId,
    vaultName: vault.name,
    activeKeyVersion: vault.activeKeyVersion,
    bootstrappedAt: new Date().toISOString(),
  };
}
