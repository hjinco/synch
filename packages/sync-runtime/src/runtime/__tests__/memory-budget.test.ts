import { createAutoLoop, pushNow } from "../../test-support/scheduler";
import { describe, expect, it, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { queueMutation } from "../../test-support/fixtures/sync";
import { SyncContentRuntime } from "../../content/content-runtime";
import { hashBytes } from "../../content/content";
import { createToken, TEST_VAULT_KEY, createPushSession } from "./helpers";

async function fixture(failCommit: boolean) {
  const store = createTestSyncStore();
  const runtime = new SyncContentRuntime({ maxBytesInFlight: 300 });
  const files = new Map<string, Uint8Array>();
  for (const [i, size] of [20, 80, 10, 10].entries()) {
    // Binary failures have no optional Markdown retry cache after a failed commit.
    const path = `${i}.${failCommit ? "bin" : "md"}`;
    const bytes = new Uint8Array(size).fill(65 + i);
    files.set(path, bytes);
    const hash = await hashBytes(bytes);
    await queueMutation(store, {
      mutationId: `mutation-${i}`,
      entryId: `entry-${i}`,
      blobId: `blob-${i}`,
      hash,
      createdAt: i,
      path,
    });
  }
  const reads: string[] = [];
  let cursor = 0;
  const session = createPushSession(async (mutation) => {
    if (failCommit) throw new Error("commit failed");
    return { cursor: ++cursor, entryId: mutation.entryId, revision: 1 };
  });
  const errors: unknown[] = [];
  const loop = createAutoLoop(store, {
    realtimeClient: {
      async openSession() {
        return session;
      },
    },
    onError: (error) => {
      errors.push(error);
    },
    pushDeps: {
      getRemoteVaultKey: () => TEST_VAULT_KEY,
      getSyncToken: async () => createToken(),
      contentRuntime: runtime,
      prepareConcurrency: 4,
      fileReader: {
        getFileSize: async (path) => files.get(path)!.byteLength,
        readBytes: async (path) => {
          reads.push(path);
          const bytes = files.get(path)!;
          return bytes.slice();
        },
      },
      blobClient: {
        uploadBlob: async () => {},
      },
    },
  });
  async function push() {
    await loop.startAutoSync();
    await pushNow(loop);
    return errors;
  }
  async function dispose() {
    loop.stopAutoSync();
    await runtime.dispose();
    await store.close();
  }
  return { store, runtime, push, dispose, reads };
}

describe("push working memory budget", () => {
  it("commits without advancing the timer when readers need the budget and admits oversized files alone", async () => {
    const f = await fixture(false);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await expect(f.push()).resolves.toEqual([]);
      expect(await f.store.getCursor()).toBe(4);
      expect(await f.store.listDirtyEntries()).toEqual([]);
      // Concurrent metadata preparation can change reservation arrival order.
      expect([...f.reads].sort()).toEqual(["0.md", "1.md", "2.md", "3.md"]);
      await f.runtime.hashFile("probe.bin", 300, async () => new Uint8Array(300));
    } finally {
      vi.useRealTimers();
      await f.dispose();
    }
  });
  it("releases ready results before joining blocked preparation after a commit failure", async () => {
    const f = await fixture(true);
    try {
      expect(await f.push()).toMatchObject([{ message: "commit failed" }]);
      await f.runtime.hashFile("probe.bin", 300, async () => new Uint8Array(300));
      expect(await f.store.listDirtyEntries()).toHaveLength(4);
    } finally {
      await f.dispose();
    }
  });
});
