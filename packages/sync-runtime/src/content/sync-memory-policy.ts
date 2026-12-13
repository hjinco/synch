import { memoryBudget } from "../wasm/bindings.js";

/** Bound concurrent work even on high-RAM devices. A single larger v2 transfer runs alone. */
export function resolveSyncMemoryBudget(input: {
  totalMemoryBytes?: number;
  isMobile: boolean;
}): number {
  return memoryBudget(input.totalMemoryBytes, input.isMobile);
}
