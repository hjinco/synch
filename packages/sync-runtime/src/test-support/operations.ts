import type { SyncRuntime } from "../bindings.js";
import type { SyncRealtimeSession } from "../realtime-contracts";
import { createVaultAdapter } from "./memory/recording-vault";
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

type Hooks = Pick<LoopHooks, "onError" | "onRetryScheduled" | "onTerminalStop">;

// Use the stored cursor at handshake. Tests deliver remote changes through
// listEntryStates, so connecting must not consume the first scripted page.
function sessionLoop(
  store: SyncStore | null,
  session: () => Partial<SyncRealtimeSession>,
  pipeline: ConstructorParameters<typeof SyncAutoLoop>[1],
  hooks: Hooks,
) {
  const loop = new SyncAutoLoop({
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => createToken(),
    ...hooks,
    realtimeClient: {
      async openSession(_url, _token, cursor) {
        return testSession({ ...session(), serverCursor: cursor });
      },
    },
  }, pipeline);
  attach(loop.schedule, store);
  return loop;
}

async function runSync(
  open: (hooks: Hooks) => SyncAutoLoop,
  work: (loop: SyncAutoLoop) => Promise<void>,
) {
  const errors: unknown[] = [];
  const loop = open({
    onError: error => { errors.push(error); },
    onRetryScheduled: () => { errors.push(new Error("Unexpected sync retry")); },
    onTerminalStop: reason => { errors.push(new Error(reason.type)); },
  });
  try {
    await work(loop);
    if (errors.length) throw errors[0];
  } finally {
    await loop.schedule.dispose();
  }
}

export function testPush(deps: PushDeps & { scan?: ScanDeps }) {
  const preparePush = bindPush(deps);
  const pull = bindPull({
    getSyncStore: deps.getSyncStore,
    getSyncToken: deps.getSyncToken,
    getRemoteVaultKey: deps.getRemoteVaultKey,
    contentRuntime: deps.contentRuntime,
    vaultAdapter: createVaultAdapter(),
    blobClient: { async downloadBlob() { throw new Error("Unexpected download"); } },
  });
  function openLoop(session: SyncRealtimeSession, hooks: Hooks) {
    return sessionLoop(deps.getSyncStore(), () => ({
      maxFileSizeBytes: session.maxFileSizeBytes,
      storageLimitBytes: session.storageLimitBytes,
      storageUsedBytes: session.storageUsedBytes,
      commitMutations: batch => session.commitMutations(batch),
      listEntryStates: request => session.listEntryStates(request),
    }), {
      ...(deps.scan && { prepareScan: bindScan(deps.scan) }),
      preparePush: socket => preparePush(socket),
      preparePull: socket => pull.preparePull(socket),
    }, hooks);
  }
  return {
    openLoop,
    pushNow: (session: SyncRealtimeSession) => runSync(hooks => openLoop(session, hooks), async loop => {
      await loop.start();
      await loop.pushNow();
    }),
  };
}

export function testPull(deps: PullDeps) {
  const { preparePull, journal } = bindPull(deps);
  type Session = Parameters<typeof preparePull>[0] & { maxFileSizeBytes?: number };

  function openLoop(session: Session, hooks: Hooks) {
    return sessionLoop(deps.getSyncStore(), () => session, { preparePull: socket => preparePull(socket) }, hooks);
  }

  return {
    openLoop,
    async recoverPendingWrites() {
      const pending = journal();
      const store = deps.getSyncStore();
      if (pending && store) await replayJournal(store, pending);
    },
    pullOnce: (session: Session) => runSync(hooks => openLoop(session, hooks), async loop => {
      await loop.start();
      await loop.requestPull();
    }),
    pullOnlyOnce: (session: Session) => runSync(hooks => openLoop(session, hooks), loop => loop.pullOnlyOnce()),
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
