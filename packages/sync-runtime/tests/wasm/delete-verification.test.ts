import { expect, vi } from "bun:test";
import { it } from "../support/memory/store-test";
import { syncedEntry, testFile } from "../support/fixtures/sync";
import { encodeUtf8, hashBytes } from "@synch/sync-runtime/content";
import {
  createPushService,
  createPushSession,
  createScan,
  localFile,
} from "../support/scenarios/operations";

it("passes both original spellings to the JS host when NFC finds a possible delete owner", async ({
  store,
}) => {
  const path = "cafe\u0301.md";
  const other = "Café.md";
  const bytes = encodeUtf8("replacement");
  await store.upsertEntry(syncedEntry({ ...testFile("old", path), hash: "old" }));
  await createScan(store).reconcileOnce();
  await store.upsertEntry(
    syncedEntry({ ...testFile("other", other), hash: await hashBytes(bytes) }),
  );

  const areSameFilePaths = vi.fn(async () => true);
  const push = createPushService(store, {
    fileReader: { readBytes: async () => bytes, areSameFilePaths },
    lookupFile: async (name) => localFile(name, bytes),
  });
  const commit = vi.fn(async () => ({ cursor: 1, entryId: "entry-old", revision: 2 }));
  await push.pushNow(createPushSession(commit));
  expect(areSameFilePaths).toHaveBeenCalledWith(path, other);
  expect(commit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ entryId: "entry-old", op: "delete" }),
  );
});
