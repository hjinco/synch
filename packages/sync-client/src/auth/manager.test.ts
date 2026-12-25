/// <reference lib="es2024.promise" />
import { beforeEach, describe, expect, it, vi } from "bun:test";
import type { HttpClient } from "@synch/sync-transport/http";
import { AuthClient, type DeviceAuthorizationStart } from "./client";
import { AuthManager, type AuthNoticeEvent } from "./manager";
import type { AuthSessionTokenStore } from "./session-token-store";

class MemoryAuthSessionTokenStore implements AuthSessionTokenStore {
  private token = "";

  async read(): Promise<string> {
    return this.token;
  }

  async write(token: string): Promise<void> {
    this.token = token.trim();
  }

  async clear(): Promise<void> {
    this.token = "";
  }
}

const testUser = { userId: "user-1", email: "user@example.com", name: "User One" };
const expiredPoll = () => vi.fn(async () => ({ status: "expired" as const, message: "expired" }));

describe("AuthManager", () => {
  let sessionTokenStore: MemoryAuthSessionTokenStore;

  beforeEach(() => {
    sessionTokenStore = new MemoryAuthSessionTokenStore();
  });

  it("treats a stored token as signed in only after the server confirms a session", async () => {
    await sessionTokenStore.write("stored-token");
    const getAuthenticatedUser = vi.fn(async () => testUser);
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser } });

    expect(manager.hasAuthenticatedSession()).toBe(false);

    expect(await manager.initialize()).toEqual({ kind: "verified" });

    expect(getAuthenticatedUser).toHaveBeenCalledWith("http://127.0.0.1:8787", "stored-token");
    expect(manager.hasAuthenticatedSession()).toBe(true);
    expect(manager.getAuthStatus()).toEqual({ state: "signed_in", displayName: "user@example.com" });
  });

  it("does not start verification with no stored session or an offline device", async () => {
    const verify = vi.fn(async () => {});
    const getAuthenticatedUser = vi.fn(async () => testUser);
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser }, isOffline: () => true });
    expect(await manager.initialize(verify)).toEqual({ kind: "anonymous" });
    expect(manager.getReadiness().state).toBe("anonymous");
    await sessionTokenStore.write("stored-token");
    expect(await manager.initialize(verify)).toEqual({ kind: "pending_network" });
    expect(manager.getReadiness().state).toBe("pending_network");
    expect(verify).not.toHaveBeenCalled();
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
  });

  it.each([true, false])("ignores whitespace in a blank session token (offline=%s)", async offline => {
    vi.spyOn(sessionTokenStore, "read").mockResolvedValue("  ");
    const getAuthenticatedUser = vi.fn(async () => testUser);
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser }, isOffline: () => offline });
    expect(await manager.initialize()).toEqual({ kind: "anonymous" });
    expect(manager.getAuthSessionToken()).toBe("");
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
  });

  it("does not restore the saved session after cancellation during a storage read", async () => {
    const abort = new AbortController();
    const read = Promise.withResolvers<string>();
    vi.spyOn(sessionTokenStore, "read").mockReturnValue(read.promise);
    const manager = createManager({ sessionTokenStore });
    const verify = vi.fn(async () => {});
    const pending = manager.initialize(verify, abort.signal);
    abort.abort();
    read.resolve("stored-token");
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(manager.getReadiness().state).toBe("anonymous");
    expect(verify).not.toHaveBeenCalled();
  });

  it("does not announce sign-out if local deletion fails after server revocation", async () => {
    await sessionTokenStore.write("saved");
    const notify = vi.fn();
    const manager = createManager({
      sessionTokenStore, notify,
      authClient: { getAuthenticatedUser: async () => testUser, signOut: async () => {} },
    });
    await manager.initialize();
    vi.spyOn(sessionTokenStore, "clear").mockRejectedValueOnce(new Error("Storage unavailable"));
    expect(await manager.signOutDevice()).toBe("clear_failed");
    expect(notify).not.toHaveBeenCalledWith({ type: "signed_out" });
    expect(await sessionTokenStore.read()).toBe("saved");

    expect(await manager.signOutDevice()).toBe("signed_out");
    expect(notify).toHaveBeenCalledWith({ type: "signed_out" });
    expect(await sessionTokenStore.read()).toBe("");
    expect(await manager.signOutDevice()).toBe("anonymous");
  });

  it.each(["success", "failure"])("ignores a verifier %s after sign-out without checking the old account", async result => {
    await sessionTokenStore.write("stored-token");
    const started = Promise.withResolvers<void>();
    const verifier = Promise.withResolvers<void>();
    const getAuthenticatedUser = vi.fn(async () => testUser);
    const manager = createManager({
      sessionTokenStore, authClient: { getAuthenticatedUser, signOut: async () => {} },
    });
    const pending = manager.initialize(() => {
      started.resolve();
      return verifier.promise;
    });
    await started.promise;
    await manager.signOutDevice();
    if (result === "success") verifier.resolve();
    else verifier.reject(new Error("denied"));
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(manager.getReadiness().state).toBe("anonymous");
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
  });

  it("verifies once and ignores a delayed display name after sign-out", async () => {
    await sessionTokenStore.write("stored-token");
    const pending = Promise.withResolvers<typeof testUser>();
    const getAuthenticatedUser = vi.fn(() => pending.promise);
    const manager = createManager({
      sessionTokenStore, authClient: { getAuthenticatedUser, signOut: async () => {} },
    });
    const verify = vi.fn(async () => {});
    expect(await manager.initialize(verify)).toEqual({ kind: "verified" });
    expect(manager.getAuthStatus()).toEqual({ state: "signed_in", displayName: null });
    await manager.refreshReadiness();
    expect(manager.getReadiness().state).toBe("verified");
    expect(verify).toHaveBeenCalledOnce();
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
    const requests = [manager.ensureDisplayName(), manager.ensureDisplayName()];
    expect(getAuthenticatedUser).toHaveBeenCalledOnce();
    await manager.signOutDevice();
    pending.resolve(testUser);
    await Promise.all(requests);
    expect(manager.getReadiness().state).toBe("anonymous");
    expect(manager.getAuthStatus()).toEqual({ state: "not_signed_in" });
  });

  it.each(["offline", "missing user"])("keeps a verified session and retries an optional display lookup (%s)", async reason => {
    await sessionTokenStore.write("stored-token");
    const getAuthenticatedUser = vi.fn<AuthClient["getAuthenticatedUser"]>(async () => testUser);
    if (reason === "offline") getAuthenticatedUser.mockRejectedValueOnce(new Error("Failed to fetch"));
    else getAuthenticatedUser.mockResolvedValueOnce(null);
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser } });
    await manager.initialize(async () => {});
    await manager.ensureDisplayName();
    expect(manager.getAuthStatus()).toEqual({ state: "signed_in", displayName: null });
    await manager.ensureDisplayName();
    expect(manager.getAuthStatus()).toEqual({ state: "signed_in", displayName: testUser.email });
  });

  it("remembers an empty profile without repeating the display lookup", async () => {
    await sessionTokenStore.write("stored-token");
    const getAuthenticatedUser = vi.fn(async () => ({ ...testUser, email: "", name: "" }));
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser } });
    await manager.initialize(async () => {});
    await manager.ensureDisplayName();
    await manager.ensureDisplayName();
    expect(manager.getAuthStatus()).toEqual({ state: "signed_in", displayName: "" });
    expect(getAuthenticatedUser).toHaveBeenCalledOnce();
  });

  it("reports a verifier error only when a separate session lookup confirms the account", async () => {
    await sessionTokenStore.write("stored-token");
    const getAuthenticatedUser = vi.fn().mockResolvedValueOnce(testUser).mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("Failed to fetch"));
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser } });
    const verificationError = new Error("access denied");
    const verify = async () => { throw verificationError; };
    expect(await manager.initialize(verify)).toEqual({ kind: "fallback_verified", verificationError });
    expect(await manager.initialize(verify)).toEqual({ kind: "rejected" });
    expect(await manager.initialize(verify)).toEqual({ kind: "pending_network" });
    expect(getAuthenticatedUser).toHaveBeenCalledTimes(3);
  });

  it("ignores a fallback session response after cancellation", async () => {
    await sessionTokenStore.write("stored-token");
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<typeof testUser>();
    const refreshUi = vi.fn();
    const manager = createManager({
      sessionTokenStore, refreshUi,
      authClient: { getAuthenticatedUser: () => { started.resolve(); return reply.promise; } },
    });
    const pending = manager.initialize(async () => { throw new Error("denied"); }, abort.signal);
    await started.promise;
    abort.abort();
    reply.resolve(testUser);
    expect(await pending).toEqual({ kind: "cancelled" });
    expect(manager.hasAuthenticatedSession()).toBe(false);
    expect(refreshUi).not.toHaveBeenCalled();
  });

  it("does not use a newer login check to confirm a stale denial for the same saved session", async () => {
    await sessionTokenStore.write("stored-token");
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<null>();
    const manager = createManager({
      sessionTokenStore,
      authClient: { getAuthenticatedUser: () => { started.resolve(); return reply.promise; } },
    });
    const old = manager.initialize(async () => { throw new Error("denied"); });
    await started.promise;
    expect(await manager.initialize(async () => {})).toEqual({ kind: "verified" });
    reply.resolve(null);
    expect(await old).toEqual({ kind: "cancelled" });
    expect(manager.hasAuthenticatedSession()).toBe(true);
  });

  it("does not start a second lookup after a network failure", async () => {
    await sessionTokenStore.write("stored-token");
    const getAuthenticatedUser = vi.fn(async () => testUser);
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser } });
    expect(await manager.initialize(async () => { throw new Error("Failed to fetch"); })).toEqual({ kind: "pending_network" });
    expect(manager.getReadiness().state).toBe("pending_network");
    expect(getAuthenticatedUser).not.toHaveBeenCalled();
  });

  it("keeps a stored token and asks for sign-in again when the server does not return a session", async () => {
    await sessionTokenStore.write("stale-token");
    const manager = createManager({
      sessionTokenStore,
      authClient: { getAuthenticatedUser: vi.fn(async () => null) },
    });

    await manager.initialize();

    expect(manager.hasAuthenticatedSession()).toBe(false);
    expect(manager.getAuthSessionToken()).toBe("stale-token");
    expect(manager.getAuthStatus()).toEqual({ state: "needs_relogin" });
    await expect(sessionTokenStore.read()).resolves.toBe("stale-token");
  });

  it("keeps a stored token and asks for sign-in again when session lookup fails", async () => {
    await sessionTokenStore.write("expired-token");
    const manager = createManager({
      sessionTokenStore,
      authClient: {
        getAuthenticatedUser: vi.fn(async () => {
          throw new Error("session lookup failed with status 401");
        }),
      },
    });

    await manager.initialize();

    expect(manager.hasAuthenticatedSession()).toBe(false);
    expect(manager.getAuthSessionToken()).toBe("expired-token");
    expect(manager.getAuthStatus()).toEqual({ state: "needs_relogin" });
    await expect(sessionTokenStore.read()).resolves.toBe("expired-token");
  });

  it("keeps a stored token pending when session lookup fails offline", async () => {
    await sessionTokenStore.write("offline-token");
    const manager = createManager({
      sessionTokenStore,
      authClient: {
        getAuthenticatedUser: vi.fn(async () => {
          throw new Error("Failed to fetch");
        }),
      },
    });

    await manager.initialize();

    expect(manager.hasAuthenticatedSession()).toBe(false);
    expect(manager.getReadiness()).toEqual({ state: "pending_network", token: "offline-token" });
    expect(manager.getAuthSessionToken()).toBe("offline-token");
    expect(manager.getAuthStatus()).toEqual({ state: "pending_network" });
    await expect(sessionTokenStore.read()).resolves.toBe("offline-token");
  });

  it("does not look up the stored session while the device is offline", async () => {
    await sessionTokenStore.write("offline-token");
    const getAuthenticatedUser = vi.fn(async () => testUser);
    const manager = createManager({
      sessionTokenStore,
      authClient: { getAuthenticatedUser },
      isOffline: () => true,
    });

    await manager.initialize();

    expect(getAuthenticatedUser).not.toHaveBeenCalled();
    expect(manager.getReadiness()).toEqual({ state: "pending_network", token: "offline-token" });
    expect(manager.getAuthStatus()).toEqual({ state: "pending_network" });
  });

  it("shares reconnect and manual session checks and ignores completion after sign-out", async () => {
    await sessionTokenStore.write("saved");
    const reply = Promise.withResolvers<typeof testUser>();
    const getAuthenticatedUser = vi.fn(() => reply.promise);
    const manager = createManager({
      sessionTokenStore, authClient: { getAuthenticatedUser, signOut: async () => {} },
    });
    await manager.initialize(async () => { throw new Error("Failed to fetch"); });
    const pending = Promise.all([manager.refreshReadiness(), manager.refreshReadiness()]);
    expect(getAuthenticatedUser).toHaveBeenCalledOnce();
    await manager.signOutDevice();
    reply.resolve(testUser);
    expect(await pending).toEqual([{ state: "anonymous" }, { state: "anonymous" }]);
    expect(manager.hasAuthenticatedSession()).toBe(false);
  });

  it("verifies a pending offline token when readiness refresh succeeds", async () => {
    await sessionTokenStore.write("recover-token");
    const getAuthenticatedUser = vi
      .fn()
      .mockRejectedValueOnce(new Error("Failed to fetch"))
      .mockResolvedValueOnce(testUser);
    const manager = createManager({ sessionTokenStore, authClient: { getAuthenticatedUser } });

    await manager.initialize();
    await expect(manager.refreshReadiness()).resolves.toEqual({ state: "verified", token: "recover-token" });

    expect(getAuthenticatedUser).toHaveBeenCalledTimes(2);
    expect(manager.hasAuthenticatedSession()).toBe(true);
    expect(manager.getReadiness()).toEqual({ state: "verified", token: "recover-token" });
    expect(manager.getAuthStatus()).toEqual({ state: "signed_in", displayName: "user@example.com" });
  });

  it("reopens the active device authorization instead of starting another one", async () => {
    const authorization = createAuthorization();
    const delay = Promise.withResolvers<void>();
    const startDeviceAuthorization = vi.fn(async () => authorization);
    const pollDeviceAuthorization = expiredPoll();
    const notify = vi.fn();
    const openExternalUrl = vi.fn();
    const refreshUi = vi.fn();
    const manager = createManager({
      sessionTokenStore,
      authClient: { startDeviceAuthorization, pollDeviceAuthorization },
      delay: async () => await delay.promise,
      notify,
      openExternalUrl,
      refreshUi,
    });

    const login = manager.beginDeviceLogin();
    await flushPromises();

    expect(manager.isDeviceLoginInProgress()).toBe(true);
    expect(startDeviceAuthorization).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).toHaveBeenLastCalledWith(
      "https://example.com/device?user_code=USER-CODE&lang=en",
    );

    const reopened = await manager.beginDeviceLogin();

    expect(reopened).toBe(false);
    expect(startDeviceAuthorization).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).toHaveBeenCalledTimes(2);
    expect(openExternalUrl).toHaveBeenLastCalledWith(
      "https://example.com/device?user_code=USER-CODE&lang=en",
    );
    expect(notify).toHaveBeenLastCalledWith({ type: "opening_browser", code: authorization.userCode });

    delay.resolve();
    await login;

    expect(manager.isDeviceLoginInProgress()).toBe(false);
  });

  it("cancels device login while waiting without polling", async () => {
    const authorization = createAuthorization();
    const delay = Promise.withResolvers<void>();
    const pollDeviceAuthorization = expiredPoll();
    const notify = vi.fn();
    const manager = createManager({
      sessionTokenStore,
      authClient: { startDeviceAuthorization: vi.fn(async () => authorization), pollDeviceAuthorization },
      delay: async () => await delay.promise,
      notify,
    });

    const login = manager.beginDeviceLogin();
    await flushPromises();

    expect(manager.isDeviceLoginInProgress()).toBe(true);

    manager.cancelDeviceLogin();

    expect(manager.isDeviceLoginInProgress()).toBe(false);
    expect(notify).toHaveBeenLastCalledWith({ type: "device_sign_in_canceled" });

    delay.resolve();
    await login;

    expect(pollDeviceAuthorization).not.toHaveBeenCalled();
  });

  it("does not open a late authorization response after cancellation", async () => {
    const authorization = createAuthorization();
    const start = Promise.withResolvers<DeviceAuthorizationStart>();
    const openExternalUrl = vi.fn();
    const manager = createManager({
      sessionTokenStore,
      authClient: { startDeviceAuthorization: vi.fn(async () => await start.promise) },
      openExternalUrl,
    });

    const login = manager.beginDeviceLogin();
    await flushPromises();

    manager.cancelDeviceLogin();
    start.resolve(authorization);
    await login;

    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(manager.isDeviceLoginInProgress()).toBe(false);
  });

  it("does not let a canceled login clear a newer login run", async () => {
    const firstAuthorization = createAuthorization();
    const secondAuthorization = {
      ...createAuthorization(),
      userCode: "SECOND-CODE",
      verificationUriComplete: "https://example.com/device?user_code=SECOND-CODE",
    };
    const firstStart = Promise.withResolvers<DeviceAuthorizationStart>();
    const secondDelay = Promise.withResolvers<void>();
    const startDeviceAuthorization = vi
      .fn<() => Promise<DeviceAuthorizationStart>>()
      .mockImplementationOnce(async () => await firstStart.promise)
      .mockResolvedValueOnce(secondAuthorization);
    const openExternalUrl = vi.fn();
    const manager = createManager({
      sessionTokenStore,
      authClient: { startDeviceAuthorization, pollDeviceAuthorization: expiredPoll() },
      delay: async () => await secondDelay.promise,
      openExternalUrl,
    });

    const firstLogin = manager.beginDeviceLogin();
    await flushPromises();
    manager.cancelDeviceLogin();

    const secondLogin = manager.beginDeviceLogin();
    await flushPromises();

    expect(manager.isDeviceLoginInProgress()).toBe(true);
    expect(openExternalUrl).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).toHaveBeenLastCalledWith(
      "https://example.com/device?user_code=SECOND-CODE&lang=en",
    );

    firstStart.resolve(firstAuthorization);
    await firstLogin;

    expect(manager.isDeviceLoginInProgress()).toBe(true);

    secondDelay.resolve();
    await secondLogin;

    expect(manager.isDeviceLoginInProgress()).toBe(false);
  });

  for (const phase of ["poll", "session lookup"]) {
    it(`discards device approval if the server changes during ${phase}`, async () => {
      const original = "https://original.example";
      let server = original;
      const getAuthenticatedUser = vi.fn(async () => {
        if (phase === "session lookup") server = "https://other.example";
        return testUser;
      });
      const manager = createManager({
        sessionTokenStore,
        getApiBaseUrl: () => server,
        authClient: {
          startDeviceAuthorization: async () => createAuthorization(),
          pollDeviceAuthorization: async () => {
            if (phase === "poll") server = "https://other.example";
            return { status: "approved", accessToken: "approved-token", expiresIn: 60, scope: "sync" };
          },
          getAuthenticatedUser,
        },
        delay: async () => {},
      });

      await manager.beginDeviceLogin();

      if (phase === "poll") expect(getAuthenticatedUser).not.toHaveBeenCalled();
      else expect(getAuthenticatedUser).toHaveBeenCalledWith(original, "approved-token");
      expect(manager.hasAuthenticatedSession()).toBe(false);
      expect(await sessionTokenStore.read()).toBe("");
      expect(manager.isDeviceLoginInProgress()).toBe(false);
    });
  }

  it("ignores a late poll response after cancellation", async () => {
    const authorization = createAuthorization();
    const poll = Promise.withResolvers<{
      status: "approved";
      accessToken: string;
      expiresIn: number;
      scope: string;
    }>();
    const getAuthenticatedUser = vi.fn(async () => testUser);
    const manager = createManager({
      sessionTokenStore,
      authClient: {
        startDeviceAuthorization: vi.fn(async () => authorization),
        pollDeviceAuthorization: vi.fn(async () => await poll.promise),
        getAuthenticatedUser,
      },
      delay: async () => {},
    });

    const login = manager.beginDeviceLogin();
    await flushPromises();

    manager.cancelDeviceLogin();
    poll.resolve({ status: "approved", accessToken: "approved-token", expiresIn: 3600, scope: "sync" });
    await login;

    expect(getAuthenticatedUser).not.toHaveBeenCalled();
    expect(manager.hasAuthenticatedSession()).toBe(false);
  });

  for (const { title, options, expectedUrl } of [
    {
      title: "opens the device sign-in page with the provided locale",
      options: { getLocale: () => "ko" },
      expectedUrl: "https://example.com/device?user_code=USER-CODE&lang=ko",
    },
    {
      title: "advertises the host app return URI when one is configured",
      options: { deviceLoginReturnUri: "obsidian://synch-device-login" },
      expectedUrl:
        "https://example.com/device?user_code=USER-CODE&lang=en&return_uri=obsidian%3A%2F%2Fsynch-device-login",
    },
  ]) {
    it(title, async () => {
      const delay = Promise.withResolvers<void>();
      const openExternalUrl = vi.fn();
      const manager = createManager({
        ...options,
        sessionTokenStore,
        openExternalUrl,
        delay: async () => await delay.promise,
        authClient: {
          startDeviceAuthorization: vi.fn(async () => createAuthorization()),
          pollDeviceAuthorization: expiredPoll(),
        },
      });
      const login = manager.beginDeviceLogin();
      await flushPromises();
      expect(openExternalUrl).toHaveBeenCalledWith(expectedUrl);
      delay.resolve();
      await login;
    });
  }

  it("clears the active authorization after device login finishes", async () => {
    const firstDelay = Promise.withResolvers<void>();
    const secondDelay = Promise.withResolvers<void>();
    const startDeviceAuthorization = vi.fn(async () => createAuthorization());
    const pollDeviceAuthorization = expiredPoll();
    const openExternalUrl = vi.fn();
    const manager = createManager({
      sessionTokenStore,
      authClient: { startDeviceAuthorization, pollDeviceAuthorization },
      delay: vi
        .fn()
        .mockImplementationOnce(async () => await firstDelay.promise)
        .mockImplementationOnce(async () => await secondDelay.promise),
      openExternalUrl,
    });

    const firstLogin = manager.beginDeviceLogin();
    await flushPromises();
    firstDelay.resolve();
    await firstLogin;

    expect(manager.isDeviceLoginInProgress()).toBe(false);

    const secondLogin = manager.beginDeviceLogin();
    await flushPromises();

    expect(startDeviceAuthorization).toHaveBeenCalledTimes(2);
    expect(openExternalUrl).toHaveBeenCalledTimes(2);

    secondDelay.resolve();
    await secondLogin;
  });

  it("does not restart authorization while the first request is still starting", async () => {
    const authorization = createAuthorization();
    const start = Promise.withResolvers<DeviceAuthorizationStart>();
    const delay = Promise.withResolvers<void>();
    const startDeviceAuthorization = vi.fn(async () => await start.promise);
    const notify = vi.fn();
    const openExternalUrl = vi.fn();
    const manager = createManager({
      sessionTokenStore,
      authClient: { startDeviceAuthorization, pollDeviceAuthorization: expiredPoll() },
      delay: async () => await delay.promise,
      notify,
      openExternalUrl,
    });

    const login = manager.beginDeviceLogin();
    await flushPromises();

    const duplicate = await manager.beginDeviceLogin();

    expect(duplicate).toBe(false);
    expect(startDeviceAuthorization).toHaveBeenCalledTimes(1);
    expect(openExternalUrl).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith({ type: "device_sign_in_starting" });

    start.resolve(authorization);
    await flushPromises();
    delay.resolve();
    await login;
  });
});

function createManager(
  overrides: Partial<{
    sessionTokenStore: AuthSessionTokenStore;
    authClient: Partial<AuthClient>;
    delay: (ms: number) => Promise<void>;
    notify: (event: AuthNoticeEvent) => void;
    getApiBaseUrl: () => string;
    getLocale: () => string;
    deviceLoginReturnUri: string;
    openExternalUrl: (url: string) => void;
    refreshUi: () => void;
    isOffline: () => boolean;
  }> = {},
): AuthManager {
  return new AuthManager({
    sessionTokenStore: overrides.sessionTokenStore ?? new MemoryAuthSessionTokenStore(),
    getApiBaseUrl: overrides.getApiBaseUrl ?? (() => "http://127.0.0.1:8787"),
    refreshUi: overrides.refreshUi ?? vi.fn(),
    authClient: Object.assign(new AuthClient(createUnusedHttpClient(), "synch-test"), overrides.authClient),
    notify: overrides.notify ?? vi.fn(),
    getLocale: overrides.getLocale ?? (() => "en"),
    deviceLoginReturnUri: overrides.deviceLoginReturnUri,
    openExternalUrl: overrides.openExternalUrl ?? vi.fn(),
    delay: overrides.delay,
    isOffline: overrides.isOffline,
  });
}

function createUnusedHttpClient(): HttpClient {
  return {
    request: async () => {
      throw new Error("http client should not be called");
    },
  };
}

function createAuthorization(): DeviceAuthorizationStart {
  return {
    deviceCode: "device-code",
    userCode: "USER-CODE",
    verificationUri: "https://example.com/device",
    verificationUriComplete: "https://example.com/device?user_code=USER-CODE",
    expiresIn: 60,
    interval: 1,
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}
