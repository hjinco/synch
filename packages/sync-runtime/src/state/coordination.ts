import { SyncStateChangedError } from "../errors";
import type { SyncEntryTables } from "../store/ports";
import type { StateCoordinator, StateStore } from "../wasm/bindings.js";
import { wasmRuntime } from "../wasm/runtime";

// Standalone services and SyncRuntime must share the same store's queue.
const coordinators = new WeakMap<object, StateCoordinator>();

export function syncStateCoordinator(store: object): StateCoordinator {
  let coordinator = coordinators.get(store);
  if (!coordinator) {
    const { StateCoordinator } = wasmRuntime();
    coordinator = new StateCoordinator();
    coordinators.set(store, coordinator);
  }
  return coordinator;
}

const changed = (error: unknown) => error instanceof SyncStateChangedError;

export function stateStore(tables: SyncEntryTables): StateStore {
  return { tables, stale: () => new SyncStateChangedError(), changed };
}
