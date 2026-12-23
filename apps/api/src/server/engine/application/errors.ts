export class VaultAccessError extends Error {
  constructor(
    readonly status: 403 | 503,
    readonly code: "sharing_suspended" | "vault_access_denied" | "sync_paused",
    message: string,
  ) {
    super(message);
  }
}

export class StaleSocketSessionError extends Error {
  constructor() {
    super("invalid_token");
  }
}

export class SyncCoordinatorApplicationError extends Error {
  readonly name = "SyncCoordinatorApplicationError";

  constructor(
    readonly code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

export function check(condition: unknown, code: string): asserts condition {
  if (!condition) throw new SyncCoordinatorApplicationError(code);
}
