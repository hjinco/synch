import {
  stripTrailingSlash,
  type HttpClient,
  type HttpRequestInput,
  type HttpResponseLike,
} from "../http/request";
import type { SyncTokenResponse } from "./token";

export interface SyncRequestDeps {
  getApiBaseUrl: () => string;
  getSyncToken: () => Promise<SyncTokenResponse>;
  invalidateSyncToken: () => void;
  httpClient: HttpClient;
}

export interface SyncRequest extends Omit<HttpRequestInput, "url"> {
  path: string;
  beforeRequest?: () => void;
}

export interface AuthorizedRequests {
  request(input: SyncRequest): Promise<HttpResponseLike>;
}

export interface SyncAccess {
  getApiBaseUrl: () => string;
  getSyncToken: (options?: { forceRefresh?: boolean }) => Promise<SyncTokenResponse>;
  authorizedRequests: AuthorizedRequests;
}

export function createSyncAccess(deps: SyncRequestDeps): SyncAccess {
  return {
    getApiBaseUrl: () => deps.getApiBaseUrl(),
    getSyncToken: (options) => {
      if (options?.forceRefresh) deps.invalidateSyncToken();
      return deps.getSyncToken();
    },
    authorizedRequests: new SyncAuthorizedRequestClient(deps),
  };
}

export class SyncAuthorizedRequestClient implements AuthorizedRequests {
  constructor(private readonly deps: SyncRequestDeps) {}

  async request(input: SyncRequest): Promise<HttpResponseLike> {
    const response = await this.send(input);
    if (response.status !== 401) return response;

    this.deps.invalidateSyncToken();
    return this.send(input);
  }

  private async send(input: SyncRequest): Promise<HttpResponseLike> {
    const token = await this.deps.getSyncToken();
    input.beforeRequest?.();
    return this.deps.httpClient.request({
      url: stripTrailingSlash(this.deps.getApiBaseUrl()) + input.path,
      method: input.method ?? "GET",
      headers: {
        authorization: `Bearer ${token.token}`,
        ...input.headers,
      },
      body: input.body,
    });
  }
}
