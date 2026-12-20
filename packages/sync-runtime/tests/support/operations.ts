import type { SyncRealtimeSession } from "./remote/session-contracts";
import { testSession } from "./remote/realtime-session";
import {
  uploadFixture,
  downloadFixture,
  type PushDeps as Uploads,
  type PullDeps as Downloads,
} from "./vault";
import { listing, type ScanDeps as Scan } from "../../src/host/local";
import type { SyncStore } from "@synch/sync-runtime/store";
import { scheduledRuntime, pushNow, type Pipeline, type LoopHooks } from "./scheduler";
import {
  attachTestStore,
  testEventRuntime,
  testSessionRuntime,
  testSelection,
  type TestSelection,
} from "./platform";

type WithStore<T> = T & TestSelection & { getSyncStore(): SyncStore | null };
export type PushDeps = WithStore<Uploads> &
  Pick<LoopHooks, "setSyncProgress" | "onBlockedSyncFilesChange">;
export type PullDeps = WithStore<Downloads> &
  Pick<LoopHooks, "setSyncProgress" | "onBlockedSyncFilesChange">;
export type ScanDeps = WithStore<Scan> & { getRemoteVaultKey(): Uint8Array };

// Exercise the same recovery gate as local vault events, without a second WASM entry point.
async function replayJournal(store: SyncStore, pipeline: Pipeline) {
  const { ops, handleLocalChange } = testEventRuntime(pipeline);
  await attachTestStore(ops, store);
  return handleLocalChange({ operation: "delete", path: "" }, () => false);
}

type Hooks = Pick<LoopHooks, "onError" | "onRetryScheduled" | "onTerminalStop">;

async function sessionLoop(
  store: SyncStore | null,
  session: () => Partial<SyncRealtimeSession>,
  pipeline: Pipeline,
  hooks: Hooks & Pick<LoopHooks, "setSyncProgress" | "onBlockedSyncFilesChange">,
) {
  const loop = scheduledRuntime(
    {
      ...hooks,
      setSyncProgress: hooks.setSyncProgress ?? (() => {}),
      realtimeClient: {
        async openSession(_url, _token, cursor) {
          return testSession({ ...session(), serverCursor: cursor });
        },
      },
    },
    pipeline,
  );
  await attachTestStore(loop, store);
  return loop;
}

async function runSync(
  open: (hooks: Hooks) => ReturnType<typeof sessionLoop>,
  work: (loop: ReturnType<typeof scheduledRuntime>, checkErrors: () => void) => Promise<void>,
) {
  const errors: unknown[] = [];
  const loop = await open({
    onError: (error) => {
      errors.push(error);
    },
    onRetryScheduled: () => {
      errors.push(new Error("Unexpected sync retry"));
    },
    onTerminalStop: (reason) => {
      errors.push(new Error(reason.type));
    },
  });
  const checkErrors = () => {
    if (errors.length) throw errors[0];
  };
  try {
    await work(loop, checkErrors);
    checkErrors();
  } finally {
    await loop.dispose();
  }
}

export function testPush(deps: PushDeps & { scan?: ScanDeps }) {
  const vault = { ...uploadFixture(deps), ...(deps.scan && listing(deps.scan)) };
  function openLoop(session: SyncRealtimeSession, hooks: Hooks) {
    return sessionLoop(
      deps.getSyncStore(),
      () => ({
        storageLimitBytes: session.storageLimitBytes,
        storageUsedBytes: session.storageUsedBytes,
        commitMutations: (batch) => session.commitMutations(batch),
        listEntryStates: (request) => session.listEntryStates(request),
      }),
      {
        ...testSelection(deps, deps.lookupFile),
        vault,
        contentRuntime: deps.contentRuntime,
      },
      {
        ...hooks,
        setSyncProgress: deps.setSyncProgress,
        onBlockedSyncFilesChange: deps.onBlockedSyncFilesChange,
      },
    );
  }
  return {
    openLoop,
    pushNow: (session: SyncRealtimeSession) =>
      runSync(
        (hooks) => openLoop(session, hooks),
        async (loop) => {
          await loop.startAutoSync();
          await pushNow(loop);
        },
      ),
  };
}

export function testPull(deps: PullDeps & { scan?: ScanDeps }) {
  const vault = { ...downloadFixture(deps), ...(deps.scan && listing(deps.scan)) };
  const pipeline = { ...testSelection(deps), vault, contentRuntime: deps.contentRuntime };
  type Session = Pick<SyncRealtimeSession, "listEntryStates">;

  function openLoop(session: Session, hooks: Hooks, host: Pipeline = pipeline) {
    return sessionLoop(deps.getSyncStore(), () => session, host, {
      ...hooks,
      setSyncProgress: deps.setSyncProgress,
      onBlockedSyncFilesChange: deps.onBlockedSyncFilesChange,
    });
  }

  return {
    openLoop,
    async recoverPendingWrites() {
      const store = deps.getSyncStore();
      if (store) await replayJournal(store, pipeline);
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
      // Inspect merged local edits before upload. Keep the scripted clock still
      // and wait for the pull without flushing the pending push.
      const paused = { ...pipeline, timer: () => () => {} };
      await runSync(
        (hooks) => openLoop(socket, hooks, paused),
        async (loop, checkErrors) => {
          await loop.startAutoSync();
          checkErrors();
          await loop.waitForSyncWork();
          if (!requested) {
            loop.advanceCursor();
            await loop.waitForSyncWork();
          }
        },
      );
    },
    pullOnlyOnce: (session: Session) =>
      runSync(
        (hooks) => openLoop(session, hooks),
        (loop) => loop.pullOnlyOnce(),
      ),
  };
}

export function testScan(deps: ScanDeps) {
  const ops = testSessionRuntime({
    contentRuntime: deps.contentRuntime,
    vault: { getRemoteVaultKey: () => deps.getRemoteVaultKey(), ...listing(deps) },
    ...testSelection(deps, deps.scanner.lookupFile?.bind(deps.scanner)),
  });
  return {
    deps,
    async reconcileOnce() {
      await attachTestStore(ops, deps.getSyncStore());
      return ops.reconcileOnce();
    },
  };
}
