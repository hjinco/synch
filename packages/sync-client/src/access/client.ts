import { requestAuthenticatedJson } from "../http/authenticated-json";
import {
  stripTrailingSlash,
  type HttpClient,
} from "@synch/sync-transport/http";
import { remoteVaultUnavailableFromApiError, type SyncTokenResponse } from "@synch/sync-transport/access";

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
      throw remoteVaultUnavailableFromApiError(error, input.vaultId) ?? error;
    }
  }
}
