import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "./wasm-path";

export function isForbiddenVaultPath(path: string, configDir: string): boolean {
  return wasmRuntime().isForbiddenVaultPath(wasmPath(path), wasmPath(configDir));
}
