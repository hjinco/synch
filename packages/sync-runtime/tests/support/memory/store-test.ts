import { it as base, vi } from "vitest";
import { createTestSyncStore, type InMemorySyncStore } from "./in-memory-sync-store";

// Require assertions for tests registered through this fixture.
vi.setConfig({ expect: { requireAssertions: true } });

export const it = base.extend<{ store: InMemorySyncStore }>({
  store: async ({ onTestFinished }, use) => {
    const store = createTestSyncStore();
    onTestFinished(() => store.close());
    await use(store);
  },
});
