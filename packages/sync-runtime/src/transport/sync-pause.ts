import { ApiRequestError } from "@synch/sync-transport/http";
import { isServerPause } from "../wasm/bindings.js";

export function serverErrorFields(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return {
    code: typeof code === "string" ? code : undefined,
    apiMessage: error instanceof ApiRequestError ? error.message : undefined,
  };
}

export function isSyncPausedError(error: unknown): error is Error {
  const { code, apiMessage } = serverErrorFields(error);
  return isServerPause(code, apiMessage);
}
