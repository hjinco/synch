import type { SyncRuntime } from "@synch/sync-runtime";
import type { SyncEngine } from "../../src/engine";
import type { SyncRuntime as TestRuntime } from "../wasm/bindings.js";

// Both public layers keep individual scan and transfer steps internal.
type Assert<T extends true> = T;
type Internal = "reconcileOnce" | "hasPendingMutations" | "waitForSyncWork" | "notifyLocalChange";
export type InternalOperationsHidden = Assert<
  Extract<keyof SyncRuntime | keyof SyncEngine, Internal> extends never ? true : false
>;
export type TestEngineCoversProduction = Assert<TestRuntime extends SyncEngine ? true : false>;
