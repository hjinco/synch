import { beforeEach, describe, expect, it, vi } from "bun:test";

import { resetObsidianMocks } from "../test-stubs/obsidian";
import {
  createConnectedPlugin,
  startPluginController,
  mockRequests,
  sessionResponse,
} from "./__tests__/readiness-helpers";

const starterPlan = {
  planId: "starter", billingInterval: "monthly", active: true, status: "active",
  cancelAtPeriodEnd: false, periodEnd: "2026-05-09T00:00:00.000Z",
} as const;

describe("SynchPluginController subscription status", () => {
  beforeEach(() => {
    resetObsidianMocks();
    vi.restoreAllMocks();
  });

  it("loads billing status for the signed-in account", async () => {
    const plugin = await createConnectedPlugin({
      apiBaseUrl: "https://api.synch.run",
    });
    const request = mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/billing/status": () => ({ status: 200, json: { ...starterPlan } }),
    });
    const controller = await startPluginController(plugin);

    await controller.ensureSubscriptionStatusCheck();

    expect(controller.getSubscriptionStatus()).toEqual({ state: "loaded", ...starterPlan });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://api.synch.run/v1/billing/status",
        headers: expect.objectContaining({
          authorization: "Bearer stored-token",
        }),
      }),
    );
  });

  it("stores a failed state for invalid billing status responses", async () => {
    const plugin = await createConnectedPlugin({
      apiBaseUrl: "https://api.synch.run",
    });
    mockRequests({
      "/v1/auth/get-session": sessionResponse,
      "/v1/billing/status": () => ({
        status: 200,
        json: { ...starterPlan, billingInterval: "weekly", periodEnd: null },
      }),
    });
    const controller = await startPluginController(plugin);

    await controller.ensureSubscriptionStatusCheck();

    expect(controller.getSubscriptionStatus()).toEqual({
      state: "failed",
      error: "invalid billing status response",
    });
  });

  it("skips billing status checks for custom API servers", async () => {
    const plugin = await createConnectedPlugin({
      apiBaseUrl: "https://custom.synch.test",
    });
    const request = mockRequests({ "/v1/auth/get-session": sessionResponse });
    const controller = await startPluginController(plugin);

    await controller.ensureSubscriptionStatusCheck();
    await controller.retrySubscriptionStatusCheck();

    expect(controller.getSubscriptionStatus()).toEqual({ state: "idle" });
    expect(request).not.toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://custom.synch.test/v1/billing/status",
      }),
    );
  });
});
