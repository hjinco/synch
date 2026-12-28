import type { SyncRuntime } from "@synch/sync-runtime";
import type { SyncEngine } from "../../src/engine";
import type { SyncRuntime as TestRuntime } from "../wasm/bindings.js";

type Assert<T extends true> = T;
type RuntimeCommands = {
  start: SyncEngine["startAutoSync"];
  resume: SyncEngine["resumeAutoSync"];
  pause(): void;
  stop(): void;
  syncNow: SyncEngine["syncNow"];
  hasInFlightSync: SyncEngine["hasInFlightSync"];
};
type Internal =
  | "reconcileOnce" | "syncOnce" | "hasPendingMutations" | "notifyLocalChange"
  | "startTransfers" | "stopTransfers" | "transferNow" | "waitForTransfers";

// The facade selects the stop scope and both Wasm builds retain the same commands.
export type RuntimeCoversCommands = Assert<SyncRuntime extends RuntimeCommands ? true : false>;
export type StopHasNoScope = Assert<Parameters<SyncRuntime["stop"]> extends [] ? true : false>;
export type TestEngineCoversProduction = Assert<TestRuntime extends SyncEngine ? true : false>;

// Tests can step through individual scans and transfers without publishing them.
export type TestOperationsAvailable = Assert<Internal extends keyof TestRuntime ? true : false>;
export type InternalOperationsHidden = Assert<Extract<keyof SyncRuntime | keyof SyncEngine, Internal> extends never ? true : false>;
