import type { AuthInitializationResult } from "@synch/sync-client/auth";
import { expect, it, vi } from "bun:test";
import { SynchStartupCoordinator } from "./startup-coordinator";

function setup() {
  const lifetime = new AbortController();
  const connection = new AbortController();
  const layout = Promise.withResolvers<void>();
  const authentication = Promise.withResolvers<AuthInitializationResult>();
  const initialize = vi.fn(() => authentication.promise);
  const handleStartupTokenError = vi.fn(async (_error: unknown) => {});
  const notifyError = vi.fn();
  const refreshUi = vi.fn();
  const startup = new SynchStartupCoordinator({
    signal: lifetime.signal,
    auth: { initialize, getReadiness: () => ({ state: "anonymous" }) },
    tokens: { prefetchToken: vi.fn() },
    sync: { handleStartupTokenError, markOffline: vi.fn() },
    readiness: {
      connectionSignal: connection.signal,
      ensureAutoSyncState: vi.fn(),
      queueAutoSyncResume: vi.fn(),
    },
    canStartSync: () => true,
    notifyError,
    refreshUi,
  });
  startup.start(layout.promise, "local");
  return {
    startup,
    lifetime,
    connection,
    layout,
    authentication,
    initialize,
    handleStartupTokenError,
    notifyError,
    refreshUi,
  };
}

const denied = { kind: "fallback_verified", verificationError: new Error("denied") } as const;

it("does not release vault operations or apply a denial if the file index fails to load", async () => {
  const { startup, layout, authentication, notifyError, handleStartupTokenError } = setup();
  const error = new Error("layout unavailable");
  authentication.resolve(denied);
  layout.reject(error);
  expect(await startup.waitForStartup()).toBe(false);
  expect(notifyError).toHaveBeenCalledExactlyOnceWith(error);
  expect(handleStartupTokenError).not.toHaveBeenCalled();
});

it("keeps vault operations waiting for layout when authentication throws unexpectedly", async () => {
  const { startup, layout, authentication, notifyError, handleStartupTokenError } = setup();
  const error = new Error("session store failed");
  const waiting = startup.waitForStartup();
  authentication.reject(error);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(startup.isPending).toBe(true);
  layout.resolve();
  expect(await waiting).toBe(true);
  expect(notifyError).toHaveBeenCalledExactlyOnceWith(error);
  expect(handleStartupTokenError).not.toHaveBeenCalled();
});

it.each([false, true])(
  "waits for layout and applies a denial only to the original connection (replaced=%s)",
  async (replaced) => {
    const { startup, connection, layout, authentication, initialize, handleStartupTokenError } =
      setup();
    expect(initialize).toHaveBeenCalledOnce();
    authentication.resolve(denied);
    await authentication.promise;
    expect(startup.isPending).toBe(true);
    expect(handleStartupTokenError).not.toHaveBeenCalled();
    if (replaced) connection.abort();
    layout.resolve();
    expect(await startup.waitForStartup()).toBe(true);
    expect(startup.isPending).toBe(false);
    if (replaced) expect(handleStartupTokenError).not.toHaveBeenCalled();
    else expect(handleStartupTokenError).toHaveBeenCalledExactlyOnceWith(denied.verificationError);
  },
);

it("releases waiters on unload even when neither layout nor authentication has completed", async () => {
  const { startup, lifetime, layout, authentication, handleStartupTokenError, refreshUi } = setup();
  const waiting = startup.waitForStartup();
  lifetime.abort();
  expect(await waiting).toBe(false);
  authentication.resolve(denied);
  layout.resolve();
  await Promise.all([authentication.promise, layout.promise]);
  expect(handleStartupTokenError).not.toHaveBeenCalled();
  expect(refreshUi).not.toHaveBeenCalled();
});

it("makes settings available if cleanup fails after confirmed denial", async () => {
  const { startup, layout, authentication, handleStartupTokenError, notifyError, refreshUi } =
    setup();
  const error = new Error("local reset failed");
  handleStartupTokenError.mockRejectedValueOnce(error);
  authentication.resolve(denied);
  layout.resolve();
  expect(await startup.waitForStartup()).toBe(true);
  expect(startup.isPending).toBe(false);
  expect(notifyError).toHaveBeenCalledExactlyOnceWith(error);
  expect(refreshUi).toHaveBeenCalledOnce();
});
