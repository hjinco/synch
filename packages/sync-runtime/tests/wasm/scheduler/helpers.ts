import type { SyncRuntime } from "../../../src/wasm/bindings.js";
import { vi } from "bun:test";
import type { createTestSyncStore } from "../../support/memory/in-memory-sync-store";
import { it as storeTest } from "../../support/memory/store-test";
import type { SyncRealtimeCallbacks } from "../../support/remote/session-contracts";
import type { SyncRealtimeSession } from "../../support/remote/session-contracts";
import { createAutoLoop, createRealtimeClient, type LoopOptions } from "../../support/scheduler";

export { createRealtimeClient };
export { createToken } from "../../support/fixtures/sync";

export function observeSessions(prepare?: (session: SyncRealtimeSession) => void, cursor = 0) {
  const callbacks: SyncRealtimeCallbacks[] = [];
  const sessions: SyncRealtimeSession[] = [];
  const realtimeClient = createRealtimeClient(
    (next) => callbacks.push(next),
    (session) => {
      vi.spyOn(session, "close");
      prepare?.(session);
      sessions.push(session);
    },
    cursor,
  );
  return { realtimeClient, sessions, callbacks };
}

function autoSyncFixture(
  store: ReturnType<typeof createTestSyncStore>,
  onFinish: (loop: SyncRuntime) => void,
) {
  const connection = observeSessions();
  return {
    ...connection,
    async create(options: LoopOptions = {}) {
      const loop = await createAutoLoop(store, {
        realtimeClient: connection.realtimeClient,
        ...options,
      });
      onFinish(loop);
      return loop;
    },
  };
}
export const it = storeTest.extend<{ sync: ReturnType<typeof autoSyncFixture> }>({
  sync: async ({ store }, use) => {
    const loops: SyncRuntime[] = [];
    try {
      await use(autoSyncFixture(store, (loop) => loops.push(loop)));
    } finally {
      await Promise.all(loops.map(loop => loop.dispose()));
    }
  },
});
