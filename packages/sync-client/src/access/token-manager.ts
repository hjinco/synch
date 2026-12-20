import type { SyncAccessClient } from "./client";
import type { SyncTokenResponse } from "@synch/sync-transport/access";

const REFRESH_SKEW_SECONDS = 15;

type TokenRequest = { purpose: "prefetch"; localVaultId: string } | { purpose: "transport" };

interface TokenCache {
  apiBaseUrl: string;
  sessionToken: string;
  vaultId: string;
  token: SyncTokenResponse | null;
}

export interface SyncTokenManagerDeps {
  getApiBaseUrl: () => string;
  getAuthSessionToken: () => string;
  getRemoteVaultId: () => string | null;
  getLocalVaultId: () => Promise<string>;
  syncAccessClient: SyncAccessClientLike;
  now?: () => number;
}

export type SyncAccessClientLike = Pick<SyncAccessClient, "issueSyncToken">;

export type SyncTokenErrorCode = "not_signed_in" | "no_active_vault" | "missing_local_vault_id";

export class SyncTokenError extends Error {
  constructor(
    readonly code: SyncTokenErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SyncTokenError";
  }
}

export class SyncTokenManager {
  private cache: TokenCache | null = null;

  constructor(private readonly deps: SyncTokenManagerDeps) {}

  // Startup already read the local ID. Only a fresh server response verifies the session.
  async prefetchToken(localVaultId: string): Promise<void> {
    this.clear();
    await this.requestToken({ purpose: "prefetch", localVaultId });
  }

  getTokenForActiveRemoteVault(): Promise<SyncTokenResponse> {
    return this.requestToken({ purpose: "transport" });
  }

  clear(): void {
    this.cache = null;
  }

  private async requestToken(request: TokenRequest): Promise<SyncTokenResponse> {
    // Clearing the cache detaches pending writes without cancelling concurrent transfers.
    const cache = this.connectionCache();
    const { apiBaseUrl, sessionToken, vaultId } = cache;
    const localVaultId =
      request.purpose === "prefetch"
        ? request.localVaultId.trim()
        : (await this.deps.getLocalVaultId()).trim();
    this.assertConnectionUnchanged(cache);
    if (!localVaultId) {
      throw new SyncTokenError("missing_local_vault_id", "Local vault ID is not available.");
    }
    if (
      cache === this.cache &&
      cache.token &&
      this.canReuseToken(cache.token, vaultId, localVaultId)
    ) {
      return cache.token;
    }

    let issued: SyncTokenResponse;
    try {
      issued = await this.deps.syncAccessClient.issueSyncToken(apiBaseUrl, sessionToken, {
        vaultId,
        localVaultId,
      });
    } finally {
      // A denial for the previous account must not disconnect the current one.
      this.assertConnectionUnchanged(cache);
    }
    this.validateTokenResponse(issued, vaultId, localVaultId, request.purpose);
    cache.token = this.canReuseToken(issued, vaultId, localVaultId) ? issued : null;
    return issued;
  }

  private connectionCache(): TokenCache {
    const sessionToken = this.deps.getAuthSessionToken().trim();
    if (!sessionToken) {
      throw new SyncTokenError("not_signed_in", "Sign in before requesting a sync token.");
    }

    const vaultId = this.deps.getRemoteVaultId()?.trim() ?? "";
    if (!vaultId) {
      throw new SyncTokenError(
        "no_active_vault",
        "Connect a vault before requesting a sync token.",
      );
    }

    const apiBaseUrl = this.deps.getApiBaseUrl();
    if (
      this.cache?.sessionToken !== sessionToken ||
      this.cache.apiBaseUrl !== apiBaseUrl ||
      this.cache.vaultId !== vaultId
    ) {
      this.cache = { apiBaseUrl, sessionToken, vaultId, token: null };
    }
    return this.cache;
  }

  private assertConnectionUnchanged(cache: TokenCache): void {
    if (
      cache.apiBaseUrl !== this.deps.getApiBaseUrl() ||
      cache.sessionToken !== this.deps.getAuthSessionToken().trim() ||
      cache.vaultId !== this.deps.getRemoteVaultId()?.trim()
    ) {
      throw new DOMException("The vault connection changed.", "AbortError");
    }
  }

  private validateTokenResponse(
    issued: SyncTokenResponse,
    vaultId: string,
    localVaultId: string,
    purpose: TokenRequest["purpose"],
  ): void {
    if (
      !issued ||
      issued.vaultId !== vaultId ||
      issued.localVaultId !== localVaultId ||
      typeof issued.token !== "string" ||
      !issued.token.trim() ||
      !Number.isFinite(issued.expiresAt) ||
      issued.expiresAt <= 0
    ) {
      throw new Error("Invalid sync token response.");
    }
    // Never use apparently expired credentials as the startup session check.
    // A fast device clock must still allow the server to verify a fresh token
    // requested for immediate use after the separate login check.
    if (purpose === "prefetch" && issued.expiresAt <= this.nowSeconds()) {
      throw new Error("Invalid sync token response.");
    }
  }

  private canReuseToken(token: SyncTokenResponse, vaultId: string, localVaultId: string): boolean {
    return (
      token.vaultId === vaultId &&
      token.localVaultId === localVaultId &&
      token.expiresAt > this.nowSeconds() + REFRESH_SKEW_SECONDS
    );
  }

  private nowSeconds(): number {
    const now = this.deps.now ?? Date.now;
    return Math.floor(now() / 1000);
  }
}
