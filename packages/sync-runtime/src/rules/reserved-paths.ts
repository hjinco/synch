import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "./wasm-path";
import { choice } from "../wasm/values";

export type SyncPathSafetyClass =
  | "normal"
  | "reserved-never-sync"
  | "reserved-config-managed";

export function classifySyncPath(
  path: string,
  configDir = "",
): SyncPathSafetyClass {
  return choice(wasmRuntime().classifySyncPath(wasmPath(path), wasmPath(configDir)),
    "normal", "reserved-never-sync", "reserved-config-managed");
}

export function isReservedSyncPath(path: string, configDir = ""): boolean {
  return classifySyncPath(path, configDir) !== "normal";
}

export function isNeverSyncReservedPath(path: string): boolean {
  return classifySyncPath(path) === "reserved-never-sync";
}

export function normalizeVaultPath(path: string): string {
  return wasmRuntime().normalizeVaultPath(wasmPath(path));
}
