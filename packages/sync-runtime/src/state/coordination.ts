import { SyncStateChangedError } from "../errors";
import { wasmPath } from "../rules/wasm-path";
import type { SyncEntryStore } from "../store/ports";
import type { StateCoordinator, StateStore, StateWatch } from "../wasm/bindings.js";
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

// A stale read can be rebuilt. Once the host starts writing, even a stale
// error may follow a partial commit and must reach the caller.
export function retrySyncStateWork<T>(work: (beginWrite: () => void) => Promise<T>): Promise<T> {
  return wasmRuntime().retryState(work, changed);
}

type ResourceStore = Pick<SyncEntryStore, "getEntryById" | "getEntryByPath">;

export function stateStore(store: ResourceStore): StateStore {
  return {
    owner: async path => (await store.getEntryByPath(path))?.entryId,
    path: async id => {
      const path = (await store.getEntryById(id))?.path;
      return path ? wasmPath(path) : undefined;
    },
    stale: () => new SyncStateChangedError(),
    changed,
  };
}

export async function withSyncState<T>(
  store: ResourceStore,
  { entryIds = [], paths = [] }: { entryIds?: string[]; paths?: string[] },
  work: () => Promise<T>,
  prepared?: StateWatch,
): Promise<T> {
  const state = prepared ?? syncStateCoordinator(store);
  const guard = await state.lock(stateStore(store), entryIds, paths.map(wasmPath));
  try {
    return await work();
  } finally {
    guard.free();
  }
}
