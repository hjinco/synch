import { describe, expect, it } from "bun:test";
import { ApiError, errorMessage, responseError } from "./api";

const DOCUMENTED_CODES = [
  "sync_paused",
  "sharing_suspended",
  "quota_exceeded",
  "vault_limit_exceeded",
  "vault_access_denied",
  "cursor_ahead_of_server",
] as const;

const LOCALES = ["en", "ko", "ja", "de", "zh-tw", "zh-cn", "uk", "ru"] as const;

describe("web api error catalog", () => {
  it("extracts specific code ahead of generic error in responseError", () => {
    const err = responseError(
      { code: "sharing_suspended", error: "forbidden", message: "raw english message" },
      "fallback",
      403,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe("sharing_suspended");
    expect(err.status).toBe(403);
    expect(err.message).toBe("raw english message");
  });

  it("extracts code from legacy error string or nested error object", () => {
    expect(responseError({ error: "quota_exceeded", message: "full" }, "fallback", 413).code).toBe(
      "quota_exceeded",
    );
    expect(
      responseError({ error: { code: "vault_limit_exceeded", message: "limit" } }, "fallback", 403)
        .code,
    ).toBe("vault_limit_exceeded");
  });

  it.each(LOCALES)(
    "localizes all 6 documented backend error codes in %s without exposing raw server strings",
    (locale) => {
      for (const code of DOCUMENTED_CODES) {
        const err = new ApiError("raw english server message", 403, code);
        const localized = errorMessage(err, "fallback", locale);
        expect(localized).not.toContain("raw english server message");
        expect(localized.length).toBeGreaterThan(0);
      }
    },
  );

  it("returns distinct localized messages for non-English locales", () => {
    const err = new ApiError("raw", 503, "sync_paused");
    const en = errorMessage(err, "fallback", "en");
    for (const locale of ["ko", "ja", "de", "zh-tw", "zh-cn", "uk", "ru"] as const) {
      expect(errorMessage(err, "fallback", locale)).not.toBe(en);
    }
  });

  it("falls back to a localized generic message including the unknown code", () => {
    const err = new ApiError("raw english server message", 500, "future_unknown_code");
    const localized = errorMessage(err, "fallback", "ko");
    expect(localized).toContain("future_unknown_code");
    expect(localized).not.toContain("raw english server message");
  });

  it("returns the error message or fallback for uncoded errors", () => {
    expect(errorMessage(new Error("plain failure"), "fallback", "en")).toBe("plain failure");
    expect(errorMessage("non-error", "fallback", "en")).toBe("fallback");
  });
});
