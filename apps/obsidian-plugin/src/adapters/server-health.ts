import { defaultHttpClient, stripTrailingSlash, type HttpClient } from "./http";

const VERSION_PATTERN = /^[a-zA-Z0-9.+-]{1,64}$/;

export type ServerHealthCheckResult =
  | { ok: true; version: string | null }
  | {
      ok: false;
      reason: "unreachable" | "http_error" | "invalid_service";
      status?: number;
      message: string;
    };

export async function checkServerHealth(
  base: string,
  httpClient: HttpClient = defaultHttpClient,
): Promise<ServerHealthCheckResult> {
  const normalizedBase = stripTrailingSlash(base);
  const healthUrl = `${normalizedBase}/health`;

  try {
    const response = await httpClient.request({ url: healthUrl });
    if (response.status !== 200) {
      return {
        ok: false,
        reason: "http_error",
        status: response.status,
        message: `Server at ${normalizedBase} returned HTTP ${response.status} from /health. Check the server URL and try again.`,
      };
    }

    const body = response.json as Record<string, unknown> | null;
    if (body?.ok !== true || body.service !== "synch-api") {
      return {
        ok: false,
        reason: "invalid_service",
        message: `Server at ${normalizedBase} did not return a valid synch-api health response.`,
      };
    }

    const version =
      typeof body.version === "string" && VERSION_PATTERN.test(body.version)
        ? body.version
        : null;

    return { ok: true, version };
  } catch {
    return {
      ok: false,
      reason: "unreachable",
      message: `Could not reach ${healthUrl}. Verify the server URL and network connection.`,
    };
  }
}
