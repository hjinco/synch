import { requestAuthenticatedJson } from "../http/authenticated-json";
import { ApiRequestError, stripTrailingSlash, type HttpClient } from "@synch/sync-transport/http";
import {
  remoteVaultUnavailableFromApiError,
  type SyncTokenResponse,
} from "@synch/sync-transport/access";

export class SyncAccessClient {
  constructor(private readonly httpClient: HttpClient) {}

  async issueSyncToken(
    apiBaseUrl: string,
    sessionToken: string,
    input: { vaultId: string; localVaultId: string; resumeSync?: boolean },
  ): Promise<SyncTokenResponse> {
    try {
      return await requestAuthenticatedJson<SyncTokenResponse>(this.httpClient, {
        url: `${stripTrailingSlash(apiBaseUrl)}/v1/sync/token`,
        token: sessionToken,
        failureMessage: (status) => `sync access request failed with status ${status}`,
        method: "POST",
        body: input,
      });
    } catch (error) {
      // A proxy can reject the token endpoint while the account is still valid.
      // Only an explicit vault denial may trigger key and store removal.
      if (
        error instanceof ApiRequestError &&
        ((error.status === 403 &&
          (error.code === "forbidden" || error.code === "vault_access_denied")) ||
          (error.status === 404 && error.code === "not_found"))
      ) {
        throw remoteVaultUnavailableFromApiError(error, input.vaultId) ?? error;
      }
      throw error;
    }
  }
}
