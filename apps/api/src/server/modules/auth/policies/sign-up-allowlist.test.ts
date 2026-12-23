import { describe, expect, it } from "vitest";

import { requiresSignUpAllowlist } from "./sign-up-allowlist";

describe("requiresSignUpAllowlist", () => {
  it("requires the allowlist for community edition with password auth enabled", () => {
    expect(requiresSignUpAllowlist("allowlist", "enabled")).toBe(true);
  });

  it("does not require the allowlist once password auth is disabled", () => {
    expect(requiresSignUpAllowlist("allowlist", "disabled")).toBe(false);
  });

  it.each(["enabled", "disabled"] as const)(
    "never requires the allowlist for managed edition when password auth is %s",
    (emailAndPassword) => {
      expect(requiresSignUpAllowlist("open", emailAndPassword)).toBe(false);
    },
  );
});
