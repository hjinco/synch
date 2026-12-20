import { beforeEach, describe, expect, it, vi } from "bun:test";

import { resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { checkServerHealth } from "./server-health";

describe("checkServerHealth", () => {
  beforeEach(resetObsidianMocks);

  it("returns ok with version when /health responds with synch-api", async () => {
    const request = vi.fn(async () => ({
      status: 200,
      json: { ok: true, service: "synch-api", version: "0.8.2" },
    }));
    setRequestUrlMock(request);

    const result = await checkServerHealth("https://sync.example.com/");

    expect(result).toEqual({ ok: true, version: "0.8.2" });
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://sync.example.com/health" }),
    );
  });

  it("returns ok with null version when version is missing or malformed", async () => {
    setRequestUrlMock(async () => ({
      status: 200,
      json: { ok: true, service: "synch-api", version: "bad version!" },
    }));

    expect(await checkServerHealth("https://sync.example.com")).toEqual({
      ok: true,
      version: null,
    });
  });

  it("rejects servers that do not identify as synch-api", async () => {
    setRequestUrlMock(async () => ({
      status: 200,
      json: { ok: true, service: "other-app" },
    }));

    const result = await checkServerHealth("https://not-synch.example.com");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("invalid_service");
      expect(result.message).toContain("synch-api");
    }
  });

  it("rejects non-200 HTTP responses with an actionable message", async () => {
    setRequestUrlMock(async () => ({ status: 503, json: null }));

    const result = await checkServerHealth("https://down.example.com");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("http_error");
      expect(result.status).toBe(503);
      expect(result.message).toContain("503");
    }
  });

  it("rejects unreachable servers with a network recovery message", async () => {
    setRequestUrlMock(async () => {
      throw new Error("ECONNREFUSED");
    });

    const result = await checkServerHealth("https://offline.example.com");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("unreachable");
      expect(result.message).toContain("https://offline.example.com/health");
    }
  });
});
