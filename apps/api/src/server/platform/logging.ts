export function logServerError(source: string, error: unknown, request?: Request): void {
  console.error("[api] internal server error", {
    source,
    request: request ? formatRequestForLog(request) : undefined,
    error: formatErrorForLog(error),
  });
}

export function formatRequestForLog(request: Request): { method: string; path: string } {
  return { method: request.method, path: new URL(request.url).pathname };
}

function errorFields({ name, message, stack }: Error) {
  return { name, message, stack };
}

function formatErrorForLog(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const cause = error.cause instanceof Error ? errorFields(error.cause) : error.cause;
  return { ...errorFields(error), cause };
}

export function formatLogError(error: unknown): Record<string, unknown> {
  return error instanceof Error
    ? { ...errorFields(error), cause: error.cause }
    : { message: String(error) };
}
