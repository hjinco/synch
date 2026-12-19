import { onTestFinished } from "bun:test";
import { testSyncStore } from "../../support/contracts/store";
import { createTestSyncStore } from "../../support/memory/in-memory-sync-store";

testSyncStore(() => {
  const store = createTestSyncStore();
  onTestFinished(() => store.close());
  return store;
});
