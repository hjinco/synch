export interface HttpRequestInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: ArrayBuffer | string;
}

export interface HttpResponseLike {
  status: number;
  json?: unknown;
  text?: string;
  arrayBuffer?: ArrayBuffer;
}

export interface HttpClient {
  request(input: HttpRequestInput): Promise<HttpResponseLike>;
}

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiRequestError";
  }
}

function firstErrorField(value: unknown, fields: string[]): string {
  if (!value || typeof value !== "object") return "";

  const record = value as Record<string, unknown>;
  for (const field of fields) {
    const text = record[field];
    if (typeof text === "string" && text.trim()) return text;
  }
  return "";
}

export function extractErrorMessage(value: unknown): string {
  return firstErrorField(value, ["message", "error"]);
}

export function extractErrorCode(value: unknown): string {
  return firstErrorField(value, ["error", "code"]);
}

export function createApiRequestError(
  response: HttpResponseLike,
  fallbackMessage: string,
): ApiRequestError {
  const message = extractErrorMessage(response.json) || fallbackMessage;
  const code = extractErrorCode(response.json) || `http_${response.status}`;
  return new ApiRequestError(response.status, code, message);
}

export function stripTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}
