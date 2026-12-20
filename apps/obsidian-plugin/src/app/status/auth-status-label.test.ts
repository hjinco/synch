import { beforeEach, describe, expect, it } from "bun:test";
import { resetObsidianMocks } from "../../test-stubs/obsidian";

import { t } from "../../i18n";
import { formatAuthNotice, formatAuthStatusLabel } from "./auth-status-label";

const status = { state: "signed_in", displayName: "user@example.com" } as const;

beforeEach(resetObsidianMocks);

describe("formatAuthStatusLabel", () => {
  it("maps each auth status to its localized label", () => {
    const signedIn = formatAuthStatusLabel(status);
    expect(signedIn).toBe(t("auth.signedIn", { name: "user@example.com" }));
    expect(signedIn).toContain("user@example.com");

    for (const displayName of [null, ""]) {
      expect(formatAuthStatusLabel({ state: "signed_in", displayName })).toBe(t("auth.signedInDevice"));
    }
    for (const [state, key] of [
      ["pending_network", "network.requiredDesc"],
      ["needs_relogin", "auth.signInAgain"],
      ["not_signed_in", "auth.notSignedIn"],
    ] as const) {
      expect(formatAuthStatusLabel({ state })).toBe(t(key));
    }
  });
});

describe("formatAuthNotice", () => {
  it("maps each auth notice event to its localized message", () => {
    for (const [type, key] of [
      ["approval_received", "auth.approvalReceived"],
      ["device_sign_in_expired", "auth.deviceSignInExpired"],
      ["device_sign_in_canceled", "auth.deviceSignInCanceled"],
      ["device_sign_in_starting", "auth.deviceSignInStarting"],
      ["signed_out", "auth.signedOutDevice"],
    ] as const) {
      expect(formatAuthNotice({ type }, status)).toBe(t(key));
    }
    expect(formatAuthNotice({ type: "signed_in" }, status)).toBe(
      formatAuthStatusLabel(status),
    );

    const failed = formatAuthNotice(
      { type: "device_sign_in_failed", message: "boom" },
      status,
    );
    expect(failed).toBe(t("auth.deviceSignInFailed", { message: "boom" }));
    expect(failed).toContain("boom");

    const openingBrowser = formatAuthNotice(
      { type: "opening_browser", code: "USER-CODE" },
      status,
    );
    expect(openingBrowser).toBe(t("auth.openingBrowser", { code: "USER-CODE" }));
    expect(openingBrowser).toContain("USER-CODE");

  });
});
