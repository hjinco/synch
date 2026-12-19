import { it as base, onTestFinished, vi } from "bun:test";
import { createTestSyncStore, type InMemorySyncStore } from "./in-memory-sync-store";

// Require assertions for tests registered through this fixture.
vi.setConfig({ expect: { requireAssertions: true } });

export const it = base.extend<{ store: InMemorySyncStore }>({
  // oxlint-disable-next-line no-empty-pattern -- Bun requires destructuring even for fixtures with no dependencies.
  store: async ({}, use) => {
    const store = createTestSyncStore();
    onTestFinished(() => store.close());
    await use(store);
  },
});
