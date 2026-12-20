import { testId } from "../../../../../test/helpers/uuid";
import { describe, expect, it } from "vitest";

import { parseSyncTokenClaimValues } from "./token-policy";

describe("parseSyncTokenClaimValues", () => {
  it("defaults a missing displayName", () => {
    expect(
      parseSyncTokenClaimValues({
        sid: "sid-1",
        socketExp: 901,
        sub: "user-1",
        vaultId: testId("vault-1"),
        localVaultId: testId("local-vault-1"),
        scope: "vault:sync",
        iat: 1,
        exp: 2,
      }),
    ).toEqual({
      sid: "sid-1",
      socketExp: 901,
      sub: "user-1",
      vaultId: testId("vault-1"),
      localVaultId: testId("local-vault-1"),
      displayName: "",
      scope: "vault:sync",
      iat: 1,
      exp: 2,
    });
  });

  it("trims displayName", () => {
    expect(
      parseSyncTokenClaimValues({
        sid: "sid-1",
        socketExp: 901,
        sub: "ada",
        vaultId: testId("vault-1"),
        localVaultId: testId("phone"),
        displayName: "  Ada  ",
        scope: "vault:sync",
        iat: 1,
        exp: 2,
      }),
    ).toMatchObject({
      displayName: "Ada",
    });
  });
});
