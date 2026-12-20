import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import {
  resetObsidianMocks,
  setRequestUrlMock,
} from "../test-stubs/obsidian";

import { createPluginWithSettings, startPluginController } from "./__tests__/readiness-helpers";

async function startCloudUpdateCheck(request: Parameters<typeof setRequestUrlMock>[0]) {
  const controller = await startPluginController(
    createPluginWithSettings({ apiBaseUrl: "https://api.synch.run" }),
  );
  setRequestUrlMock(request);
  return controller;
}

describe("SynchPluginController community plugin update check", () => {
  beforeEach(resetObsidianMocks);

  afterEach(() => {
    vi.useRealTimers();
  });

  it("deduplicates in-flight update checks", async () => {
    const response = Promise.withResolvers<unknown>();
    const request = vi.fn(() => response.promise);
    const controller = await startCloudUpdateCheck(request);

    const firstCheck = controller.ensureCommunityPluginUpdateCheck();
    const secondCheck = controller.ensureCommunityPluginUpdateCheck();

    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "checking",
      currentVersion: "0.0.1",
    });
    expect(request).toHaveBeenCalledTimes(1);

    response.resolve({
      status: 200,
      text: '<guid isPermaLink="false">release:plugin:synch:0.0.2</guid>',
    });
    await Promise.all([firstCheck, secondCheck]);

    expect(request).toHaveBeenCalledTimes(1);
    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "update_available",
      currentVersion: "0.0.1",
      latestVersion: "0.0.2",
    });
  });

  it("stores failed update checks for settings rendering", async () => {
    const request = vi.fn(async () => ({
      status: 200,
      text: "<rss></rss>",
    }));
    const controller = await startCloudUpdateCheck(request);

    await controller.ensureCommunityPluginUpdateCheck();

    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "failed",
      currentVersion: "0.0.1",
      error: expect.any(String),
    });
  });

  it("refreshes plugin update checks after five minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(0);
    const request = vi.fn(async () => ({
      status: 200,
      text: '<guid isPermaLink="false">release:plugin:synch:0.0.1</guid>',
    }));
    const controller = await startCloudUpdateCheck(request);

    await controller.ensureCommunityPluginUpdateCheck();
    await controller.ensureCommunityPluginUpdateCheck();

    expect(request).toHaveBeenCalledTimes(1);

    vi.setSystemTime(5 * 60 * 1000);
    await controller.ensureCommunityPluginUpdateCheck();

    expect(request).toHaveBeenCalledTimes(2);
  });

  it("skips community update checks for self-hosted servers", async () => {
    const request = vi.fn();
    setRequestUrlMock(request);
    const controller = await startPluginController(
      createPluginWithSettings({ apiBaseUrl: "https://custom.synch.test" }),
    );
    await controller.ensureCommunityPluginUpdateCheck();

    expect(request).not.toHaveBeenCalled();
    expect(controller.getCommunityPluginUpdateStatus()).toEqual({
      state: "idle",
      currentVersion: "0.0.1",
    });
  });
});
