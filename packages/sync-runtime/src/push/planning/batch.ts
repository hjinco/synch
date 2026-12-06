import type { BatchReadiness } from "./types";
import { wasmRuntime } from "../../wasm/runtime";

export function pushBatchSize(input: BatchReadiness): number {
  return wasmRuntime().pushBatchSize(
    input.ready, input.timerExpired, input.preparationFinished, input.waitingForMemory,
  );
}
