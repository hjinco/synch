import { syncAccessPublicError } from "../access/errors";
import { SyncCoordinatorApplicationError } from "../../../engine";

const DOMAIN_STATUS: Record<string, 400 | 403 | 404 | 409 | 413 | 503 | 504 | 507> = {
  invalid_request: 400,
  invalid_batch: 400,
  batch_too_large: 413,
  batch_busy: 503,
  batch_timeout: 504,
  invalid_upload: 400,
  invalid_declaration: 400,
  invalid_cursor: 400,
  invalid_read: 400,
  size_mismatch: 400,
  checksum_mismatch: 400,
  upload_forbidden: 403,
  read_forbidden: 403,
  upload_not_found: 404,
  object_not_found: 404,
  metadata_capacity: 507,
  object_write_failed: 503,
  storage_timeout: 504,
  sync_state_uninitialized: 409,
  quota_exceeded: 413,
  blob_already_live: 409,
  blob_size_changed: 409,
};

export function mapSyncCoordinatorApplicationError(error: unknown): Response | undefined {
  const syncAccess = syncAccessPublicError(error);
  if (syncAccess) {
    const code = syncAccessErrorCode(error, syncAccess.code);
    return response(
      { code, error: syncAccess.code, message: syncAccess.message },
      syncAccess.status,
    );
  }
  if (!(error instanceof SyncCoordinatorApplicationError)) return undefined;
  if (error.code === "sync_paused") {
    return response(
      {
        code: "sync_paused",
        error: "sync_paused",
        message: "vault sync is temporarily paused for repair",
      },
      503,
    );
  }
  if (error.code === "not_found") {
    return response(
      { code: "not_found", error: "not_found", message: messageOf(error, "not found") },
      404,
    );
  }
  const status = DOMAIN_STATUS[error.code];
  if (status) {
    return response(
      {
        code: error.code,
        error: domainPublicCode(error.code),
        reason: error.code,
        message: messageOf(error, "request failed"),
      },
      status,
    );
  }
  if (error.code === "stale_revision" || error.code === "version_mismatch") {
    return response(
      { code: error.code, error: error.code, message: conflictErrorMessage(error) },
      409,
    );
  }
  return response(
    { code: error.code, error: error.code, message: messageOf(error, "request failed") },
    409,
  );
}

function syncAccessErrorCode(error: unknown, fallback: string): string {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    error.code
  ) {
    return error.code;
  }
  return fallback;
}

function domainPublicCode(code: string): string {
  switch (code) {
    case "blob_already_live":
    case "blob_size_changed":
      return "conflict";
    default:
      return code;
  }
}

function conflictErrorMessage(error: SyncCoordinatorApplicationError): string {
  if (error.code === "stale_revision") {
    return `expected base revision ${String(error.details.expectedBaseRevision)} but received ${String(error.details.receivedBaseRevision)}`;
  }
  return messageOf(error, "restore payload does not match the requested version");
}

function messageOf(error: SyncCoordinatorApplicationError, fallback: string): string {
  return typeof error.details.message === "string" ? error.details.message : fallback;
}

function response(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
