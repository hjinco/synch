import { AuthClient } from "@synch/sync-client/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import { SYNCH_SETTINGS_KEY } from "../settings/schema";
import { createMockPlugin, getNotices, resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { SynchPluginController } from "./plugin-controller";

describe("SynchPluginController server health checks", () => {
  beforeEach(resetObsidianMocks);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function setup() {
    const plugin = createMockPlugin();
    let storedData: Record<string, unknown> = {
      [SYNCH_SETTINGS_KEY]: { apiBaseUrl: "https://existing.example.com" },
    };
    vi.spyOn(plugin, "loadData").mockImplementation(async () => storedData);
    vi.spyOn(plugin, "saveData").mockImplementation(async (next: unknown) => {
      storedData = next as Record<string, unknown>;
    });

    const saveStates: boolean[] = [];
    const controller = new SynchPluginController({
      plugin,
      refreshUi: () => {},
      emitUiEvent: (event) => {
        if (event.type === "server-save-state-changed") saveStates.push(controller.isChangingApiServer());
      },
    });
    await controller.initialize(Promise.resolve());
    await controller.waitForStartup();
    return { controller, plugin, saveStates };
  }

  it("blocks updateApiBaseUrl when /health fails and preserves the previous server URL", async () => {
    const { controller } = await setup();

    setRequestUrlMock(async () => ({ status: 200, json: { ok: true, service: "wrong-service" } }));
    await expect(controller.updateApiBaseUrl("https://bad.example.com")).rejects.toThrow("synch-api");
    expect(controller.getApiBaseUrl()).toBe("https://existing.example.com");

    setRequestUrlMock(async () => ({ status: 200, json: { ok: true, service: "synch-api", version: "0.8.2" } }));
    await controller.updateApiBaseUrl("https://good.example.com/");
    expect(controller.getApiBaseUrl()).toBe("https://good.example.com");
    await controller.stop();
  });

  it("blocks sign-in through the health check and settings write, then uses the saved server", async () => {
    const { controller, plugin, saveStates } = await setup();
    const start = vi.spyOn(AuthClient.prototype, "startDeviceAuthorization").mockRejectedValue(new Error("offline"));
    const health = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    const saved = Promise.withResolvers<void>();
    setRequestUrlMock(async () => {
      await health.promise;
      return { status: 200, json: { ok: true, service: "synch-api" } };
    });
    vi.spyOn(plugin, "saveData").mockImplementationOnce(async () => {
      saving.resolve();
      await saved.promise;
    });

    const change = controller.updateApiBaseUrl("https://new.example.com");
    try {
      await controller.beginDeviceLogin();
      expect(start).not.toHaveBeenCalled();
      await expect(controller.updateApiBaseUrl("https://other.example.com")).rejects.toThrow();
      health.resolve();
      await saving.promise;
      await controller.beginDeviceLogin();
      expect(start).not.toHaveBeenCalled();
      expect(saveStates).toEqual([true]);
      expect(getNotices()).toEqual([]);
      saved.resolve();
      await change;
      expect(saveStates).toEqual([true, false]);
      await controller.beginDeviceLogin();
      expect(start).toHaveBeenCalledWith("https://new.example.com");
    } finally {
      health.resolve();
      saved.resolve();
      await change;
      await controller.stop();
    }
  });

  it("keeps the old server available for login after an offline health check", async () => {
    const { controller, saveStates } = await setup();
    const start = vi.spyOn(AuthClient.prototype, "startDeviceAuthorization").mockRejectedValue(new Error("offline"));
    setRequestUrlMock(async () => { throw new Error("offline"); });
    await expect(controller.updateApiBaseUrl("https://new.example.com")).rejects.toThrow("Could not reach");
    expect(saveStates).toEqual([true, false]);
    await controller.beginDeviceLogin();
    expect(start).toHaveBeenCalledWith("https://existing.example.com");
    await controller.stop();
  });

  it("rejects a server change while device authorization is starting", async () => {
    const { controller } = await setup();
    const pending = Promise.withResolvers<never>();
    vi.spyOn(AuthClient.prototype, "startDeviceAuthorization").mockReturnValue(pending.promise);
    const login = controller.beginDeviceLogin();
    try {
      await expect(controller.updateApiBaseUrl("https://new.example.com")).rejects.toThrow("cancel sign-in");
      expect(controller.getApiBaseUrl()).toBe("https://existing.example.com");
    } finally {
      pending.reject(new Error("offline"));
      await login;
      await controller.stop();
    }
  });
});
