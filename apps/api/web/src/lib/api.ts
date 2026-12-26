import { localizeBackendErrorCode } from "./error-messages";
import { getLocale } from "./i18n";
import { signIn } from "./navigation";

export interface User {
  id: string;
  email: string;
  name: string;
}
export interface Session {
  user: User;
}
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
  }
}
async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorCode(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}

export function responseError(
  value: unknown,
  fallback: string,
  status: number,
): ApiError {
  if (!record(value)) return new ApiError(fallback, status);
  const nested = record(value.error) ? value.error : undefined;
  const message = [value.message, value.error_description, nested?.message ?? value.error]
    .find((item): item is string => typeof item === "string" && item.length > 0);
  const code = errorCode(value.code) ?? errorCode(nested?.code ?? value.error);
  return new ApiError(message ?? fallback, status, code);
}

function currentLocale(locale?: string): string {
  if (locale) return locale;
  try {
    return getLocale();
  } catch {
    return "en";
  }
}

export function errorMessage(
  error: unknown,
  fallback: string,
  locale?: string,
): string {
  const code = record(error) ? errorCode(error.code) : undefined;
  if (code) {
    return localizeBackendErrorCode(code, currentLocale(locale));
  }
  return error instanceof Error ? error.message : fallback;
}
export async function request<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    fallback: string;
    redirectUnauthorized?: boolean;
    expectedStatus?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  const response = await fetch(path, {
    method: options.method ?? "GET",
    credentials: "include",
    signal: options.signal,
    ...(options.body === undefined
      ? {}
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(options.body),
        }),
  });
  const value = await readJson(response);
  options.signal?.throwIfAborted();
  if (!response.ok || (options.expectedStatus !== undefined && response.status !== options.expectedStatus)) {
    if (response.status === 401 && options.redirectUnauthorized !== false)
      signIn(getLocale());
    throw responseError(value, options.fallback, response.status);
  }
  return value as T;
}
export async function getSession(
  fallback: string,
  signal?: AbortSignal,
): Promise<Session | null> {
  try {
    return await request<Session | null>("/v1/auth/get-session", {
      fallback,
      signal,
      redirectUnauthorized: false,
    });
  } catch (error) {
    if (error instanceof ApiError && [401, 403].includes(error.status))
      return null;
    throw error;
  }
}
export function signOut(fallback: string): Promise<unknown> {
  return request("/v1/auth/sign-out", { method: "POST", body: {}, fallback });
}
