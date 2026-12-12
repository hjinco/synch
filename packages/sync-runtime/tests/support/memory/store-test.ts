import { it as base, vi } from "vitest";
import { createTestSyncStore, type InMemorySyncStore } from "./in-memory-sync-store";

// Oxlint cannot recognize Vitest tests imported through this fixture module.
vi.setConfig({ expect: { requireAssertions: true } });

export const it = base.extend<{ store: InMemorySyncStore }>({
  store: async ({ onTestFinished }, use) => {
    const store = createTestSyncStore();
    onTestFinished(() => store.close());
    await use(store);
  },
});
