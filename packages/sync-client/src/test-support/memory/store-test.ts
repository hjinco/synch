import { it as base } from "vitest";
import { createTestSyncStore, type InMemorySyncStore } from "./in-memory-sync-store";

export const it = base.extend<{ store: InMemorySyncStore }>({
  store: async ({}, use) => {
    const store = createTestSyncStore();
    try {
      await use(store);
    } finally {
      await store.close();
    }
  },
});
