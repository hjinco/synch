import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import { SYNCH_SETTINGS_KEY } from "../settings/schema";
import { createMockPlugin, resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { SynchPluginController } from "./plugin-controller";

describe("SynchPluginController server health checks", () => {
  beforeEach(resetObsidianMocks);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("blocks updateApiBaseUrl when /health fails and preserves the previous server URL", async () => {
    const plugin = createMockPlugin();
    let storedData: Record<string, unknown> = {
      [SYNCH_SETTINGS_KEY]: { apiBaseUrl: "https://existing.example.com" },
    };
    vi.spyOn(plugin, "loadData").mockImplementation(async () => storedData);
    vi.spyOn(plugin, "saveData").mockImplementation(async (next: unknown) => {
      storedData = next as Record<string, unknown>;
    });

    const controller = new SynchPluginController({
      plugin,
      refreshUi: () => {},
    });
    await controller.initialize(Promise.resolve());
    await controller.waitForStartup();

    setRequestUrlMock(async () => ({ status: 200, json: { ok: true, service: "wrong-service" } }));
    await expect(controller.updateApiBaseUrl("https://bad.example.com")).rejects.toThrow("synch-api");
    expect(controller.getApiBaseUrl()).toBe("https://existing.example.com");

    setRequestUrlMock(async () => ({ status: 200, json: { ok: true, service: "synch-api", version: "0.8.2" } }));
    await controller.updateApiBaseUrl("https://good.example.com/");
    expect(controller.getApiBaseUrl()).toBe("https://good.example.com");
    await controller.stop();
  });
});
