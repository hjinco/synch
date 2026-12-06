import type { TextMergeResult } from "./types";
import { wasmRuntime } from "../wasm/runtime";

export function mergeText3(base: string, local: string, remote: string): TextMergeResult {
  const text = wasmRuntime().mergeText3(base, local, remote);
  return text === undefined ? { status: "conflict" } : { status: "clean", text };
}
