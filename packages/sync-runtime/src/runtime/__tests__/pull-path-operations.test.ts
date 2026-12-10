import { describe, expect, vi } from "vitest";
import { it } from "../../test-support/memory/store-test";
import { createSyncRuntime } from "../host";
import { testPlatform } from "../../test-support/platform";
import {
  createCommit,
  createPullService,
  createVaultAdapter,
  encryptedBlobs,
  encryptRemoteMetadata,
  hashText,
  remotePage,
  singlePageSession,
} from "../../test-support/scenarios/pull";

describe("Pull path operations", () => {
  it.for(["rename", "delete"] as const)(
    "reports a skipped remote file and clears its warning after a remote %s",
    async (operation, { store, onTestFinished }) => {
      const runtime = createSyncRuntime(testPlatform());
      runtime.setStore(store);
      onTestFinished(() => runtime.dispose());
      const adapter = createVaultAdapter({});
      const path = "bad:name.md";
      const hash = await hashText("remote content");
      const onBlockedSyncFilesChange = vi.fn();
      const service = createPullService(store, adapter, {
        blobClient: await encryptedBlobs({ "blob-remote": "remote content" }),
        onBlockedSyncFilesChange,
      });
      await service.pullOnce(await remotePage(1, [{ entryId: "remote", blobId: "blob-remote", path, hash }]));

      expect(adapter.files.size).toBe(0);
      expect(await store.listDirtyEntries()).toEqual([]);
      await expect(runtime.listBlockedSyncFiles()).resolves.toEqual([
        { path, reason: "incompatible_path", encryptedSizeBytes: null, maxFileSizeBytes: null },
      ]);
      expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(1);

      const deleted = operation === "delete";
      await service.pullOnce(
        singlePageSession(2, [createCommit({
          cursor: 2,
          entryId: "remote",
          revision: 2,
          baseRevision: 1,
          op: deleted ? "delete" : "upsert",
          blobId: deleted ? null : "blob-remote",
          encryptedMetadata: await encryptRemoteMetadata({
            entryId: "remote",
            revision: 2,
            deleted,
            blobId: deleted ? null : "blob-remote",
            path: deleted ? path : "safe.md",
            hash,
          }),
        })]),
      );
      await expect(runtime.listBlockedSyncFiles()).resolves.toEqual([]);
      expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(2);
      if (!deleted) expect(adapter.text("safe.md")).toBe("remote content");

      await service.pullOnce(singlePageSession(2, []));
      expect(onBlockedSyncFilesChange).toHaveBeenCalledTimes(2);
    },
  );
});
