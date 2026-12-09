import { describe, expect, vi } from "vitest";
import { createTestSyncStore } from "../../test-support/memory/in-memory-sync-store";
import type { SyncRealtimeCallbacks } from "../../test-support/remote/session-contracts";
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

  it("passes the stored cursor and vault to the host and closes the pull-only socket", async ({ store, sync }) => {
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
    );
    expect(sync.onPull).toHaveBeenCalledTimes(1);
    expect(sync.onPush).not.toHaveBeenCalled();
    expect(sessionClosed).toBe(true);
  });

  it("rejects blocked changes read from the JavaScript store before opening a socket", async ({ store, sync }) => {
    await markEntryDirty(store, {
      mutationId: "mutation-1",
      entryId: "entry-1",
      op: "delete",
      baseRevision: 0,
      blobId: null,
      hash: null,
      status: "blocked",
      blockedReason: "incompatible_path",
      encryptedMetadata: "encrypted-metadata",
      createdAt: 1,
    });
    const openSession = vi.fn(createRealtimeClient().openSession);
    const runtime = sync.create({ realtimeClient: { openSession } });
    await expect(runtime.pullOnlyOnce()).rejects.toThrow("no pending local changes");
    expect(openSession).not.toHaveBeenCalled();
  });

  it("rejects incomplete host reads and preserves the original store error on retry", async ({ store, sync }) => {
    const runtime = sync.create();
    const failure = new Error("store unavailable");
    vi.spyOn(store, "readEntries").mockResolvedValueOnce([[]]).mockRejectedValueOnce(failure);

    await expect(runtime.pullOnlyOnce()).rejects.toThrow("wrong number of rows");
    await expect(runtime.pullOnlyOnce()).rejects.toBe(failure);
    expect(sync.sessions).toHaveLength(0);
    await runtime.pullOnlyOnce();
    expect(sync.sessions).toHaveLength(1);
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
