import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "./wasm-path";

export function isPortableVaultPath(path: string): boolean {
  return wasmRuntime().isPortableVaultPath(wasmPath(path));
}
