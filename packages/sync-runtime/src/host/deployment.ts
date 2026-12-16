import { isManagedSyncHost } from "../wasm/bindings.js";

export function apiHostname(base: string): string | undefined {
  try {
    return new URL(base).hostname || undefined;
  } catch {
    return undefined;
  }
}

export function isManagedSyncServer(base: string): boolean {
  const hostname = apiHostname(base);
  return hostname !== undefined && isManagedSyncHost(hostname);
}
