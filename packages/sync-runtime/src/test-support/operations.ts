import type { SyncRuntime } from "../bindings.js";
import { wasmRuntime } from "../wasm";
import { testSession } from "./remote/realtime-session";
import { bindPush, type PushDeps as Uploads } from "../host/uploads";
import { bindPull, type PullDeps as Downloads } from "../host/downloads";
import { bindScan, type ScanDeps as Scan } from "../host/local";
import type { Journal } from "../host/journal";
import type { SyncStore } from "../store/ports";
import { SyncAutoLoop, type LoopHooks } from "./scheduler";
import { createToken } from "./fixtures/sync";
import { testSessionRuntime } from "./platform";

type WithStore<T> = Omit<T, "getSyncStore"> & { getSyncStore(): SyncStore | null };
export type PushDeps = WithStore<Uploads>;
export type PullDeps = WithStore<Downloads>;
export type ScanDeps = WithStore<Scan>;

type Bindings = ReturnType<typeof wasmRuntime>;
type Drivers = Pick<typeof import("../adapter-bindings.js"), "testPush">;

function hasDrivers(module: Bindings): module is Bindings & Drivers {
  return "testPush" in module && typeof module.testPush === "function";
}

// Always use the module that created the runtime. A handle from another
// Wasm instance refers to unrelated memory, even with identical declarations.
function drivers() {
  const module = wasmRuntime();
  if (!hasDrivers(module)) throw new Error("Import the adapter test setup before the runtime in this suite.");
  return module;
}

function attach(runtime: SyncRuntime, store: SyncStore | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  runtime.setStore(store);
}

// Exercise the same recovery gate as local vault events, without a second WASM entry point.
export function replayJournal(store: SyncStore, journal: Journal) {
  const ops = testSessionRuntime({ journal: () => journal });
  attach(ops, store);
  return ops.handleLocalChange({
    path: value => value,
    localOnly: false,
    open: () => { throw new Error("Unexpected event"); },
    queued: () => { throw new Error("Unexpected mutation"); },
  }, { operation: "delete", path: "" }, () => false);
}

export function testPush(deps: PushDeps & { scan?: ScanDeps }) {
  const ops = testSessionRuntime(deps.scan ? { prepareScan: bindScan(deps.scan) } : {});
  const preparePush = bindPush(deps);
  return {
    async pushPendingMutations(
      session: Parameters<typeof preparePush>[0], progress = deps.onProgress,
      shouldYield?: () => boolean, options?: { priorityEntryIds?: readonly string[] },
    ) {
      attach(ops, deps.getSyncStore());
      return drivers().testPush(
        ops, preparePush(session, progress),
        [...(options?.priorityEntryIds ?? [])], shouldYield,
      );
    },
  };
}

export function testPull(deps: PullDeps) {
  const { preparePull, journal } = bindPull(deps);
  type Session = Parameters<typeof preparePull>[0] & { maxFileSizeBytes?: number };

  function openLoop(session: Session, hooks: Pick<LoopHooks, "onError" | "onRetryScheduled" | "onTerminalStop">) {
    // Match the handshake cursor so only the explicit request consumes a page.
    const loop = new SyncAutoLoop({
      getApiBaseUrl: () => "http://127.0.0.1:8787",
      getSyncToken: async () => createToken(),
      ...hooks,
      realtimeClient: {
        async openSession(_url, _token, cursor) {
          return testSession({ ...session, serverCursor: cursor });
        },
      },
    }, { preparePull: socket => preparePull(socket) });
    attach(loop.schedule, deps.getSyncStore());
    return loop;
  }

  async function pull(session: Session, readOnly: boolean) {
    const errors: unknown[] = [];
    const loop = openLoop(session, {
      onError: error => { errors.push(error); },
      onRetryScheduled: () => { errors.push(new Error("Unexpected pull retry")); },
      onTerminalStop: reason => { errors.push(new Error(reason.type)); },
    });
    try {
      if (readOnly) {
        await loop.pullOnlyOnce();
      } else {
        await loop.start();
        await loop.requestPull();
        if (errors.length) throw errors[0];
      }
    } finally {
      await loop.schedule.dispose();
    }
  }

  return {
    openLoop,
    async recoverPendingWrites() {
      const pending = journal();
      const store = deps.getSyncStore();
      if (pending && store) await replayJournal(store, pending);
    },
    pullOnce: (session: Session) => pull(session, false),
    pullOnlyOnce: (session: Session) => pull(session, true),
  };
}

export function testScan(deps: ScanDeps) {
  const ops = testSessionRuntime({ prepareScan: bindScan(deps) });
  return {
    deps,
    async reconcileOnce() {
      attach(ops, deps.getSyncStore());
      return ops.reconcileOnce();
    },
  };
}
