import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { testPlatform } from "../support/platform";
import type { InMemoryVaultAdapter } from "../support/memory/in-memory-vault-adapter";
import {
  createSyncEngine,
  type SyncEngine,
  type SyncEngineDeps,
} from "@synch/sync-runtime/testing";
import type { SyncChangeSource, SyncChangeSourceContext } from "@synch/sync-runtime";

export { CONFIG_DIR } from "../support/platform";

class TestSyncChangeSource implements SyncChangeSource {
  private context: SyncChangeSourceContext | null = null;

  start(context: SyncChangeSourceContext): void {
    this.context = context;
  }

  requireContext(): SyncChangeSourceContext {
    if (!this.context) {
      throw new Error("change source was not started");
    }

    return this.context;
  }
}

interface TestRuntimeContext {
  syncRuntime: SyncEngine;
  changeSource: TestSyncChangeSource;
  setHttpHandler: (handler: (input: HttpRequestInput) => Promise<HttpResponseLike>) => void;
}

export function createTestRuntime(
  vault: InMemoryVaultAdapter,
  overrides: Partial<SyncEngineDeps> = {},
): TestRuntimeContext {
  let httpHandler: (input: HttpRequestInput) => Promise<HttpResponseLike> = async () => {
    throw new Error("http mock is not configured");
  };
  const changeSource = new TestSyncChangeSource();
  const syncRuntime = createSyncEngine(
    testPlatform({ changeSource, ...overrides }, vault, (input) => httpHandler(input)),
  );

  return {
    syncRuntime,
    changeSource,
    setHttpHandler: (handler) => {
      httpHandler = handler;
    },
  };
}
