import { describe, expect, vi } from "vitest";
import { createRealtimeClient, it } from "./helpers";

describe("SyncRuntime pull-only", () => {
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

  it("preserves the JS session error from the opening callback", async ({ sync }) => {
    const error = new Error("session failed");
    const runtime = sync.create({
      realtimeClient: createRealtimeClient(callbacks => callbacks.onError(error)),
    });
    await expect(runtime.pullOnlyOnce()).rejects.toBe(error);
  });
});
