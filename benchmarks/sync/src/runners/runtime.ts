import * as runtime from "@synch/sync-runtime";
import * as testing from "@synch/sync-runtime/testing";
import type { SyncEngine, SyncEngineDeps } from "@synch/sync-runtime/testing";

// The comparison driver runs this same file against historical checkouts.
type LegacyConstructor = new (deps: SyncEngineDeps) => SyncEngine;
function runtimeFactory(exports: { createSyncRuntime: (deps: SyncEngineDeps) => SyncEngine } | {
  SyncRuntime?: LegacyConstructor;
  SyncEngine?: LegacyConstructor;
}) {
  if ("createSyncRuntime" in exports && exports.createSyncRuntime) return exports.createSyncRuntime;
  const Runtime = ("SyncRuntime" in exports && exports.SyncRuntime) || ("SyncEngine" in exports && exports.SyncEngine);
  if (!Runtime) throw new Error("This checkout has no supported sync runtime.");
  return (deps: SyncEngineDeps) => new Runtime(deps);
}

export const createRuntime = runtimeFactory({ createSyncRuntime: testing.createSyncEngine, ...runtime });

// Pinned comparison workers also run on revisions where the host received
// file completions through a required diagnostics object.
export function fileCallbacks(completed: (path: string) => void, failed: (error: unknown) => void) {
  const onFileSync: NonNullable<SyncEngineDeps["onFileSync"]> = event => {
    if (event.type === "file_sync_completed") completed(event.path);
  };
  return {
    onFileSync,
    diagnostics: {
      record: onFileSync, recordError: failed, clear() {},
      getSnapshot: () => ({ count: 0, text: "", records: [] }), subscribe: () => () => {},
    },
  };
}

type Transfers = Pick<SyncEngine, "startTransfers" | "stopTransfers" | "transferNow" | "hasInFlightSync" | "drain">;
type LegacyTransfers = {
  startAutoSync: Transfers["startTransfers"];
  stopAutoSync: Transfers["stopTransfers"];
  syncNow: Transfers["transferNow"];
  hasInFlightSyncWork: Transfers["hasInFlightSync"];
} & (Pick<Transfers, "drain"> | { flushDebouncedPushAndWaitForInFlight(): Promise<void> });

// Older test runtimes used today's full-sync names for transfer-only operations.
// Keep this compatibility at the comparison boundary, including the original receiver.
export function transferControls(engine: Transfers | LegacyTransfers): Transfers {
  if ("transferNow" in engine) return engine;
  return {
    startTransfers: () => engine.startAutoSync(),
    stopTransfers: scope => engine.stopAutoSync(scope),
    transferNow: () => engine.syncNow(),
    hasInFlightSync: () => engine.hasInFlightSyncWork(),
    drain: () => "drain" in engine ? engine.drain() : engine.flushDebouncedPushAndWaitForInFlight(),
  };
}

type TestStore = ReturnType<typeof testing.createTestSyncStore>;

// The same benchmark runs against historical checkouts that only expose setStore.
export async function attachBenchmarkVault(
  runtime: SyncEngine | { setStore(store: TestStore): void },
  store: TestStore,
  remoteVaultId: string,
) {
  if ("attachVault" in runtime) return runtime.attachVault(store, remoteVaultId);
  runtime.setStore(store);
  const localVaultId = await store.readLocalVaultId();
  await store.writeSyncConnection({ localVaultId, remoteVaultId, lastPulledCursor: 0 });
  return localVaultId;
}
