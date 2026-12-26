import type { SyncRuntime } from "@synch/sync-runtime";
import type { SyncEngine } from "../../src/engine";
import type { SyncRuntime as TestRuntime } from "../wasm/bindings.js";

type Assert<T extends true> = T;
type Commands = "startAutoSync" | "resumeAutoSync" | "stopAutoSync" | "syncNow" | "hasInFlightSync";
type Internal =
  | "reconcileOnce" | "syncOnce" | "hasPendingMutations" | "notifyLocalChange"
  | "startTransfers" | "stopTransfers" | "transferNow" | "waitForTransfers";

// The public facade and both Wasm builds agree on the full sync commands.
export type EngineCoversCommands = Assert<SyncEngine extends Pick<SyncRuntime, Commands> ? true : false>;
export type TestEngineCoversProduction = Assert<TestRuntime extends SyncEngine ? true : false>;

// Tests can step through individual scans and transfers without publishing them.
export type TestOperationsAvailable = Assert<Internal extends keyof TestRuntime ? true : false>;
export type InternalOperationsHidden = Assert<Extract<keyof SyncRuntime | keyof SyncEngine, Internal> extends never ? true : false>;
