import type { SyncRuntime } from "../bindings.js";
import type { SyncRealtimeSession } from "../realtime-contracts";
import { createVaultAdapter } from "./memory/recording-vault";
import { testSession } from "./remote/realtime-session";
import { pushHost, type PushDeps as Uploads } from "../host/uploads";
import { pullHost, type PullDeps as Downloads } from "../host/downloads";
import { scanHost, type ScanDeps as Scan } from "../host/local";
import type { RecoveryHost } from "../host/journal";
import type { SyncStore } from "../store/ports";
import { SyncAutoLoop, type LoopHooks } from "./scheduler";
import { createToken } from "./fixtures/sync";
import { testSessionRuntime, testSelection, type TestSelection } from "./platform";

type WithStore<T> = T & TestSelection & { getSyncStore(): SyncStore | null };
export type PushDeps = WithStore<Uploads> & Pick<LoopHooks, "setSyncProgress">;
export type PullDeps = WithStore<Downloads> & Pick<LoopHooks, "setSyncProgress">;
export type ScanDeps = WithStore<Scan>;

function attach(runtime: SyncRuntime, store: SyncStore | null) {
  if (!store) throw new Error("Sync store is not initialized.");
  runtime.setStore(store);
}

// Exercise the same recovery gate as local vault events, without a second WASM entry point.
function replayJournal(store: SyncStore, recovery: RecoveryHost, selection: ReturnType<typeof testSelection>) {
  const ops = testSessionRuntime({ recovery, ...selection });
  attach(ops, store);
  return ops.handleLocalChange({
    path: value => value,
    localOnly: false,
    open: () => { throw new Error("Unexpected event"); },
    queued: () => { throw new Error("Unexpected mutation"); },
  }, { operation: "delete", path: "" }, () => false);
}

type Hooks = Pick<LoopHooks, "onError" | "onRetryScheduled" | "onTerminalStop">;

function sessionLoop(
  store: SyncStore | null,
  session: () => Partial<SyncRealtimeSession>,
  pipeline: ConstructorParameters<typeof SyncAutoLoop>[1],
  hooks: Hooks & Pick<LoopHooks, "setSyncProgress">,
) {
  const loop = new SyncAutoLoop({
    getApiBaseUrl: () => "http://127.0.0.1:8787",
    getSyncToken: async () => createToken(),
    ...hooks,
    setSyncProgress: hooks.setSyncProgress ?? (() => {}),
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
  const push = pushHost(deps);
  const pull = pullHost({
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
      ...(deps.scan && { scan: scanHost(deps.scan) }),
      ...testSelection(deps, deps.lookupFile), push, pull,
    }, { ...hooks, setSyncProgress: deps.setSyncProgress });
  }
  return {
    openLoop,
    pushNow: (session: SyncRealtimeSession) => runSync(hooks => openLoop(session, hooks), async loop => {
      await loop.start();
      await loop.pushNow();
    }),
  };
}

export function testPull(deps: PullDeps & { scan?: ScanDeps }) {
  const pull = pullHost(deps);
  const selection = testSelection(deps);
  type Session = Pick<SyncRealtimeSession, "listEntryStates"> & { maxFileSizeBytes?: number };

  function openLoop(session: Session, hooks: Hooks) {
    return sessionLoop(deps.getSyncStore(), () => session, {
      ...selection, pull, ...(deps.scan && { scan: scanHost(deps.scan) }),
    }, { ...hooks, setSyncProgress: deps.setSyncProgress });
  }

  return {
    openLoop,
    async recoverPendingWrites() {
      const store = deps.getSyncStore();
      if (store) await replayJournal(store, pull.recovery, selection);
    },
    async pullOnce(session: Session) {
      // Reconnecting can already pull newly included files. Consume each scripted page once.
      let requested = false;
      const socket = {
        ...session,
        listEntryStates(request: Parameters<Session["listEntryStates"]>[0]) {
          requested = true;
          return session.listEntryStates(request);
        },
      };
      await runSync(hooks => openLoop(socket, hooks), async loop => {
        await loop.start();
        await loop.waitForInFlightDrain();
        if (!requested) await loop.requestPull();
      });
    },
    pullOnlyOnce: (session: Session) => runSync(hooks => openLoop(session, hooks), loop => loop.pullOnlyOnce()),
  };
}

export function testScan(deps: ScanDeps) {
  const ops = testSessionRuntime({ scan: scanHost(deps), ...testSelection(deps, deps.scanner.lookupFile?.bind(deps.scanner)) });
  return {
    deps,
    async reconcileOnce() {
      attach(ops, deps.getSyncStore());
      return ops.reconcileOnce();
    },
  };
}
