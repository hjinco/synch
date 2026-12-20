import { Hono } from "hono";
import { describe, expect, it } from "vitest";

import metadata from "../../../../metadata.json";
import { registerPluginVersionRoutes } from "./routes";

const app = new Hono();
registerPluginVersionRoutes(app);

describe("legacy plugin version check", () => {
  const minVersion = metadata.minClientVersion["obsidian-plugin"];
  const check = (version: string) =>
    app.request(`/v1/obsidian-plugin/version-check?version=${version}`);

  it("accepts the minimum and later releases", async () => {
    for (const version of [minVersion, "99.0.0"]) {
      const response = await check(version);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      await expect(response.json()).resolves.toEqual({
        status: "ok",
        minVersion,
        apiMajor: 1,
      });
    }
  });

  it("requires an update below the client minimum", async () => {
    const response = await check(versionBelow(minVersion));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: "update_required",
      minVersion,
      message: expect.any(String),
      apiMajor: 1,
    });
  });

  it("rejects malformed versions", async () => {
    expect((await check("0.0.8-beta.1")).status).toBe(400);
  });
});

// Returns a strict x.y.z version just below the given one, so the
// "update required" case stays valid if the minimum version changes.
function versionBelow(version: string): string {
  const parts = version.split(".").map(Number);
  const lastNonZero = parts.findLastIndex((part) => part > 0);
  if (lastNonZero < 0) {
    throw new Error(`No version exists below ${version}`);
  }

  return parts
    .map((part, index) => {
      if (index < lastNonZero) return part;
      return index === lastNonZero ? part - 1 : 0;
    })
    .join(".");
}
