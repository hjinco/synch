import type { HttpRequestInput, HttpResponseLike } from "@synch/sync-transport/http";
import { testPlatform } from "../support/platform";
import type { InMemoryVaultAdapter } from "../support/memory/in-memory-vault-adapter";
import {
  type SyncChangeSource,
  type SyncChangeSourceContext,
  type SyncRuntimeDeps,
  createSyncRuntime,
  type SyncRuntime,
} from "@synch/sync-runtime";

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
  syncRuntime: SyncRuntime;
  changeSource: TestSyncChangeSource;
  setHttpHandler: (handler: (input: HttpRequestInput) => Promise<HttpResponseLike>) => void;
}

export function createTestRuntime(
  vault: InMemoryVaultAdapter,
  overrides: Partial<SyncRuntimeDeps> = {},
): TestRuntimeContext {
  let httpHandler: (input: HttpRequestInput) => Promise<HttpResponseLike> = async () => {
    throw new Error("http mock is not configured");
  };
  const changeSource = new TestSyncChangeSource();
  const syncRuntime = createSyncRuntime(testPlatform(
    { changeSource, ...overrides }, vault, input => httpHandler(input),
  ));

  return {
    syncRuntime,
    changeSource,
    setHttpHandler: (handler) => {
      httpHandler = handler;
    },
  };
}
