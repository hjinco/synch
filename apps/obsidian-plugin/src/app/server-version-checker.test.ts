import { describe, expect, it, vi } from "vitest";

import { SynchServerPluginVersionChecker } from "./server-version-checker";

describe("SynchServerPluginVersionChecker", () => {
  it("checks the configured server with the current plugin version", async () => {
    const required = { status: "update_required", minVersion: "1.2.0", apiMajor: 1, message: "Update required." };
    const request = vi.fn(async () => ({ status: 200, json: { ...required } }));
    const checker = new SynchServerPluginVersionChecker({ request });

    await expect(checker.check("https://api.synch.test/", "1.1.0")).resolves.toEqual(required);
    expect(request).toHaveBeenCalledWith({
      url: "https://api.synch.test/v1/obsidian-plugin/version-check?version=1.1.0",
    });
  });

  it("fails on non-2xx and invalid responses", async () => {
    for (const response of [{ status: 500, json: {} }, { status: 200, json: { status: "update_required" } }]) {
      const checker = new SynchServerPluginVersionChecker({ request: async () => response });
      await expect(checker.check("https://api.synch.test", "1.1.0")).rejects.toThrow();
    }
  });
});
