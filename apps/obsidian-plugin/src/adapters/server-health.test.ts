import { beforeEach, describe, expect, it } from "bun:test";

import { resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { checkServerHealth } from "./server-health";

describe("checkServerHealth", () => {
  beforeEach(resetObsidianMocks);

  it("returns ok with null version when version is malformed", async () => {
    setRequestUrlMock(async () => ({
      status: 200,
      json: { ok: true, service: "synch-api", version: "bad version!" },
    }));

    expect(await checkServerHealth("https://sync.example.com")).toEqual({
      ok: true,
      version: null,
    });
  });

  it("reports the HTTP status when the health check fails", async () => {
    setRequestUrlMock(async () => ({ status: 503, json: null }));
    expect(await checkServerHealth("https://down.example.com")).toMatchObject({
      ok: false,
      reason: "http_error",
      status: 503,
      message: expect.stringContaining("503"),
    });
  });
});
