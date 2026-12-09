import { wasmRuntime } from "../wasm";

/** Bound concurrent work even on high-RAM devices. A single larger v2 transfer runs alone. */
export function resolveSyncMemoryBudget(input: {
  totalMemoryBytes?: number;
  isMobile: boolean;
}): number {
  return wasmRuntime().memoryBudget(input.totalMemoryBytes, input.isMobile);
}
