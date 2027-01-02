import { requestAuthenticatedJson } from "../http/authenticated-json";
import {
  ApiRequestError,
  stripTrailingSlash,
  type HttpClient,
} from "@synch/sync-transport/http";
import { remoteVaultUnavailableFromApiError } from "@synch/sync-transport/access";
import { SharingClient, type SharingOrganizationSummary } from "../sharing/client";
import type {
  CreateRemoteVaultResponse,
  RemoteVaultBootstrapResponse,
  RemoteVaultKeyWrapper,
  RemoteVaultSummaryResponse,
} from "./types";

// The server may have created the vault even though the client received no ID.
export class VaultCreationUnconfirmedError extends Error {
  constructor(readonly cause?: unknown) {
    super("Could not confirm vault creation.");
    this.name = "VaultCreationUnconfirmedError";
  }
}

export class RemoteVaultClient {
  constructor(private readonly httpClient: HttpClient) {}

  async listRemoteVaults(
    apiBaseUrl: string,
    sessionToken: string,
  ): Promise<RemoteVaultSummaryResponse> {
    return await requestAuthenticatedJson<RemoteVaultSummaryResponse>(this.httpClient, {
      url: `${stripTrailingSlash(apiBaseUrl)}/v1/vaults`,
      token: sessionToken,
      failureMessage: vaultRequestFailure,
    });
  }

  async readStorageStatus(apiBaseUrl: string, sessionToken: string, vaultId: string) {
    const status = await requestAuthenticatedJson<{ storageUsedBytes: number; storageLimitBytes: number }>(this.httpClient, {
      url: `${stripTrailingSlash(apiBaseUrl)}/v1/vaults/${encodeURIComponent(vaultId)}/storage`,
      token: sessionToken,
      failureMessage: vaultRequestFailure,
    });
    if (![status.storageUsedBytes, status.storageLimitBytes].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error("Invalid vault storage status");
    }
    return status;
  }

  async listOrganizations(apiBaseUrl: string, sessionToken: string): Promise<SharingOrganizationSummary[]> {
    return new SharingClient(this.httpClient, apiBaseUrl, sessionToken).organizationSummaries();
  }

  async createRemoteVault(
    apiBaseUrl: string,
    sessionToken: string,
    input: { name: string; organizationId?: string; initialWrapper: RemoteVaultKeyWrapper },
  ): Promise<CreateRemoteVaultResponse> {
    let result: CreateRemoteVaultResponse;
    try {
      result = await requestAuthenticatedJson<CreateRemoteVaultResponse>(this.httpClient, {
        url: `${stripTrailingSlash(apiBaseUrl)}/v1/vaults`,
        token: sessionToken,
        failureMessage: vaultRequestFailure,
        method: "POST",
        body: input,
      });
    } catch (error) {
      if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500 && error.status !== 408) {
        throw error;
      }
      throw new VaultCreationUnconfirmedError(error);
    }
    if (typeof result?.vault?.id !== "string" || !result.vault.id.trim()) {
      throw new VaultCreationUnconfirmedError();
    }
    return result;
  }

  async getRemoteVaultBootstrap(
    apiBaseUrl: string,
    sessionToken: string,
    vaultId: string,
  ): Promise<RemoteVaultBootstrapResponse> {
    try {
      return await requestAuthenticatedJson<RemoteVaultBootstrapResponse>(this.httpClient, {
        url: `${stripTrailingSlash(apiBaseUrl)}/v1/vaults/${encodeURIComponent(vaultId)}/bootstrap`,
        token: sessionToken,
        failureMessage: vaultRequestFailure,
      });
    } catch (error) {
      throw remoteVaultUnavailableFromApiError(error, vaultId) ?? error;
    }
  }
}

function vaultRequestFailure(status: number): string {
  return `vault request failed with status ${status}`;
}
