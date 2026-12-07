import { wasmRuntime } from "../wasm/runtime";
import { wasmPath } from "./wasm-path";

export function isAutoMergeTextPath(path: string): boolean {
  return wasmRuntime().isAutoMergeTextPath(wasmPath(path));
}
