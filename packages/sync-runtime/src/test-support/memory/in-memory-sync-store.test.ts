import { onTestFinished } from "vitest";
import { testSyncStore } from "../contracts/store";
import { createTestSyncStore } from "./in-memory-sync-store";

testSyncStore(() => {
  const store = createTestSyncStore();
  onTestFinished(() => store.close());
  return store;
});
