import { createAutoLoop } from "../../test-support/scheduler";
import { describe, expect, it, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import { queueMutation } from "../../test-support/fixtures/sync";
import { BytesInFlightBudget } from "../../content/bytes-in-flight";
import { encryptedSyncBlobSize } from "../../crypto/crypto";
import { hashBytes } from "../../content/content";
import { SyncContentRuntime } from "../../content/content-runtime";
import { createToken, TEST_VAULT_KEY, createPushSession } from "./helpers";

async function fixture(failCommit: boolean) {
  const store = createTestSyncStore();
  const budget = new BytesInFlightBudget(300);
  const runtime = new SyncContentRuntime({ byteBudget: budget });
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
    expect(budget.bytesInFlight).toBeGreaterThan(0);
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
      getSyncStore: () => store,
      getRemoteVaultKey: () => TEST_VAULT_KEY,
      getSyncToken: async () => createToken(),
      contentRuntime: runtime,
      prepareConcurrency: 4,
      fileReader: {
        getFileSize: async (path) => files.get(path)!.byteLength,
        readBytes: async (path) => {
          reads.push(path);
          const bytes = files.get(path)!;
          expect(budget.bytesInFlight).toBeGreaterThanOrEqual(bytes.byteLength * 4);
          if (bytes.byteLength === 80)
            expect(budget.bytesInFlight).toBe(bytes.byteLength + 3 * encryptedSyncBlobSize(bytes.byteLength));
          else expect(budget.bytesInFlight).toBeLessThanOrEqual(300);
          return bytes.slice();
        },
      },
      blobClient: {
        uploadBlob: async () => {
          expect(budget.bytesInFlight).toBeGreaterThan(0);
        },
      },
    },
  });
  async function push() {
    await loop.start();
    await loop.pushNow();
    return errors;
  }
  async function dispose() {
    loop.stop();
    await runtime.dispose();
    await store.close();
  }
  return { store, budget, push, dispose, reads };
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
      expect(f.budget.bytesInFlight).toBe(0);
      expect(f.budget.pendingReservations).toBe(0);
    } finally {
      vi.useRealTimers();
      await f.dispose();
    }
  });
  it("releases ready results before joining blocked preparation after a commit failure", async () => {
    const f = await fixture(true);
    try {
      expect(await f.push()).toMatchObject([{ message: "commit failed" }]);
      expect(f.budget.bytesInFlight).toBe(0);
      expect(f.budget.pendingReservations).toBe(0);
      expect(await f.store.listDirtyEntries()).toHaveLength(4);
    } finally {
      await f.dispose();
    }
  });
});
