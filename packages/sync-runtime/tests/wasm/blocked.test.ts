import { expect, vi } from "bun:test";
import { createEmptyEntryRecord } from "@synch/sync-runtime/store";
import { createSyncEngine } from "@synch/sync-runtime/testing";
import { it } from "../support/memory/store-test";
import { testPlatform } from "../support/platform";

it("rejects an unpaired surrogate before it can turn into another vault path", async ({ store }) => {
  const runtime = createSyncEngine(testPlatform());
  await runtime.attachVault(store, "vault-1");
  const row = {
    ...createEmptyEntryRecord("bad"),
    remoteKnown: true, remotePath: "bad:" + String.fromCharCode(0xd800) + ".md",
    remoteRevision: 1, remoteDeleted: false, remoteUpdatedAt: 1,
  };
  vi.spyOn(store, "readEntries").mockImplementation(async lookups =>
    lookups.map(lookup => lookup === "all" ? [row] : []));
  try {
    const invalid = row.remotePath;
    row.remotePath = "한글:1.md";
    await expect(runtime.listBlockedSyncFiles()).resolves.toMatchObject([{ path: row.remotePath }]);
    row.remotePath = invalid;
    await expect(runtime.listBlockedSyncFiles()).rejects.toThrow();
  } finally {
    await runtime.dispose();
  }
});
