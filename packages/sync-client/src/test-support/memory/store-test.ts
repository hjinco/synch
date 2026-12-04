import { it as base } from "vitest";
import { createTestSyncStore, type InMemorySyncStore } from "./in-memory-sync-store";

export const it = base.extend<{ store: InMemorySyncStore }>({
  store: async ({ onTestFinished }, use) => {
    const store = createTestSyncStore();
    onTestFinished(() => store.close());
    await use(store);
  },
});
