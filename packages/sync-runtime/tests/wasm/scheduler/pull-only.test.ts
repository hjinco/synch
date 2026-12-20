import { describe, expect, vi } from "bun:test";
import { createRealtimeClient, it, observeSessions } from "./helpers";

describe("SyncRuntime pull-only", () => {
  it("passes the stored cursor and vault to the host and closes the pull-only socket", async ({
    store,
    sync,
  }) => {
    await store.setCursor(4);

    const { realtimeClient, sessions } = observeSessions((session) => {
      vi.spyOn(session, "listEntryStates");
      vi.spyOn(session, "commitMutations");
    }, 7);
    const openSession = vi.fn(realtimeClient.openSession);
    const autoLoop = await sync.create({ realtimeClient: { openSession } });

    await autoLoop.pullOnlyOnce();

    expect(openSession).toHaveBeenCalledWith(
      "http://127.0.0.1:8787",
      expect.objectContaining({ vaultId: "vault-1" }),
      4,
      expect.any(Object),
    );
    expect(sessions[0].listEntryStates).toHaveBeenCalledTimes(1);
    expect(sessions[0].commitMutations).not.toHaveBeenCalled();
    expect(sessions[0].close).toHaveBeenCalledOnce();
  });

  it("rejects incomplete host reads and preserves the original store error on retry", async ({
    store,
    sync,
  }) => {
    const runtime = await sync.create();
    const failure = new Error("store unavailable");
    vi.spyOn(store, "readEntries").mockResolvedValueOnce([[]]).mockRejectedValueOnce(failure);

    await expect(runtime.pullOnlyOnce()).rejects.toThrow("wrong number of rows");
    await expect(runtime.pullOnlyOnce()).rejects.toBe(failure);
    expect(sync.sessions).toHaveLength(0);
    await runtime.pullOnlyOnce();
    expect(sync.sessions).toHaveLength(1);
  });

  it("preserves the JS session error from the opening callback", async ({ sync }) => {
    const error = new Error("session failed");
    const runtime = await sync.create({
      realtimeClient: createRealtimeClient((callbacks) => callbacks.onError(error)),
    });
    await expect(runtime.pullOnlyOnce()).rejects.toBe(error);
  });
});
