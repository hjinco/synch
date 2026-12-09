import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import type { SyncRealtimeCallbacks } from "../../realtime-contracts";
import { createAutoLoop, createRealtimeClient, it } from "./helpers";
import { markEntryDirty } from "../../test-support/entries";

describe("SyncRuntime pull-only", () => {
  it.each(["success", "failure"])(
    "excludes other sessions until a pull-only %s completes",
    async (outcome) => {
      const store = createTestSyncStore();
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const onPull = vi.fn(async () => {
        await pending;
        if (outcome === "failure") throw new Error("pull failed");
      });
      const openSession = vi.fn(createRealtimeClient().openSession);
      const autoLoop = createAutoLoop(store, { onPull, realtimeClient: { openSession } });
      const pull = autoLoop.pullOnlyOnce();
      const result = pull.catch((error: unknown) => error);
      try {
        await vi.waitFor(() => expect(onPull).toHaveBeenCalledTimes(1));
        expect(autoLoop.hasInFlightSyncWork()).toBe(true);
        await expect(autoLoop.startAutoSync()).rejects.toThrow("pull-only session");
        await expect(autoLoop.detachLocalVaultFromServer()).rejects.toThrow("pull-only session");
        await expect(autoLoop.pullOnlyOnce()).rejects.toThrow("pull-only session");
        expect(openSession).toHaveBeenCalledTimes(1);
        finish();
        if (outcome === "failure") expect(await result).toEqual(new Error("pull failed"));
        else expect(await result).toBeUndefined();
        expect(autoLoop.hasInFlightSyncWork()).toBe(false);
        expect(await autoLoop.startAutoSync()).toBe(true);
        expect(openSession).toHaveBeenCalledTimes(2);
      } finally {
        finish();
        await result;
        autoLoop.stopAutoSync();
        await store.close();
      }
    },
  );

  it("pulls once without scheduling pending local mutations for push", async ({ store, sync }) => {
    await store.setCursor(4);

    let sessionClosed = false;
    const realtimeClient = createRealtimeClient(
      undefined,
      (session) => {
        session.close = () => {
          sessionClosed = true;
        };
      },
      7,
    );
    const openSession = vi.fn(realtimeClient.openSession);
    const autoLoop = sync.create({ realtimeClient: { openSession } });

    await autoLoop.pullOnlyOnce();

    expect(openSession).toHaveBeenCalledWith(
      "http://127.0.0.1:8787",
      expect.objectContaining({ vaultId: "vault-1" }),
      4,
      expect.any(Object),
      expect.any(AbortSignal),
    );
    expect(sync.onPull).toHaveBeenCalledTimes(1);
    expect(sync.onPush).not.toHaveBeenCalled();
    expect(sessionClosed).toBe(true);
  });

  it("refuses to run alongside the auto-sync loop", async ({ sync }) => {
    const autoLoop = sync.create();

    await autoLoop.startAutoSync();
    await expect(autoLoop.pullOnlyOnce()).rejects.toThrow(
      "requires the auto-sync loop and all in-flight sync work to be stopped",
    );
  });

  it.each([null, "file_too_large", "incompatible_path"] as const)(
    "refuses to pull with a pending local change (blocked reason %s)",
    async (blockedReason) => {
      const store = createTestSyncStore();
      await markEntryDirty(store, {
        mutationId: "mutation-1",
        entryId: "entry-1",
        op: "delete",
        baseRevision: 0,
        blobId: null,
        hash: null,
        status: blockedReason ? "blocked" : "pending",
        blockedReason,
        encryptedMetadata: "encrypted-metadata",
        createdAt: 1,
      });
      const onPull = vi.fn(async () => {});
      const openSession = vi.fn(createRealtimeClient().openSession);
      const autoLoop = createAutoLoop(store, { onPull, realtimeClient: { openSession } });

      await expect(autoLoop.pullOnlyOnce()).rejects.toThrow("no pending local changes");
      expect(openSession).not.toHaveBeenCalled();
      expect(onPull).not.toHaveBeenCalled();
      await store.close();
    },
  );

  it("explains how to rebuild state when the local cursor is ahead", async ({ store, sync }) => {
    await store.setCursor(8);
    const autoLoop = sync.create({ realtimeClient: createRealtimeClient(undefined, undefined, 7) });

    await expect(autoLoop.pullOnlyOnce()).rejects.toThrow("Move .synch/sync.sqlite aside");
  });

  it.each(["opening", "pulling"])(
    "propagates session errors while %s and still closes the session",
    async (phase) => {
      const store = createTestSyncStore();
      let sessionClosed = false;
      const sessionError = new Error("session failed");
      let callbacks: SyncRealtimeCallbacks | undefined;
      const onPull = vi.fn(async () => {
        callbacks?.onError(sessionError);
        callbacks?.onError(new Error("later failure"));
      });
      const autoLoop = createAutoLoop(store, {
        onPull,
        realtimeClient: createRealtimeClient(
          (openedCallbacks) => {
            callbacks = openedCallbacks;
            if (phase === "opening") callbacks.onError(sessionError);
          },
          (session) => {
            session.close = () => {
              sessionClosed = true;
            };
          },
        ),
      });

      await expect(autoLoop.pullOnlyOnce()).rejects.toBe(sessionError);
      expect(onPull).toHaveBeenCalledTimes(phase === "pulling" ? 1 : 0);
      expect(sessionClosed).toBe(true);
      await store.close();
    },
  );
});
