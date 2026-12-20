import { createApiRequestError, type HttpClient } from "@synch/sync-transport/http";

export async function requestAuthenticatedJson<T>(
  http: HttpClient,
  {
    url,
    token,
    failureMessage,
    method = "GET",
    body,
  }: {
    url: string;
    token: string;
    failureMessage: (status: number) => string;
    method?: string;
    body?: unknown;
  },
): Promise<T> {
  const response = await http.request({
    url,
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status < 200 || response.status >= 300) {
    throw createApiRequestError(response, failureMessage(response.status));
  }
  return response.json as T;
}
