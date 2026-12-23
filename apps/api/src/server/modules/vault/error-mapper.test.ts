import { describe, expect, it } from "vitest";
import { VaultApplicationError } from "./errors";
import { mapVaultApplicationError } from "./error-mapper";

describe("mapVaultApplicationError", () => {
  it("includes stable code alongside error and message for forbidden errors", async () => {
    const res = mapVaultApplicationError(new VaultApplicationError("forbidden"));
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({
      code: "vault_access_denied",
      error: "forbidden",
      message: "vault access denied",
    });
  });

  it("includes code, error, and message for vault_limit_exceeded", async () => {
    const res = mapVaultApplicationError(
      new VaultApplicationError("vault_limit_exceeded", { planName: "Free", limit: 1 }),
    );
    expect(res?.status).toBe(403);
    expect(await res?.json()).toEqual({
      code: "vault_limit_exceeded",
      error: "vault_limit_exceeded",
      message: "Free allows 1 synced vault",
    });
  });

  it("includes code, error, and message for not_found", async () => {
    const res = mapVaultApplicationError(new VaultApplicationError("not_found"));
    expect(res?.status).toBe(404);
    expect(await res?.json()).toEqual({
      code: "not_found",
      error: "not_found",
      message: "vault not found",
    });
  });
});
