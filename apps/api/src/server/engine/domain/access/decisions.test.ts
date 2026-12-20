import { expect, it } from "vitest";
import { reconcileSharing, sharingDenial } from "./decisions";

it("retains the highest revoked version and the longest outstanding token lifetime", () => {
  const previous = { key: "user:member", minimumVersion: 3, expiresAt: 50 };
  const current = new Map([[previous.key, previous]]);
  const changes = reconcileSharing(
    current,
    {
      grants: [
        { userId: "member", accessVersion: 4 },
        { userId: "member", accessVersion: 2 },
      ],
      suspended: false,
    },
    40,
  );
  expect(changes).toEqual({ writes: [{ ...previous, minimumVersion: 4 }], remove: "vault" });
  expect(current.get(previous.key)).toEqual(previous);
  expect(sharingDenial(current, "member", 2, 49)?.code).toBe("vault_access_denied");
  expect(sharingDenial(current, "member", 3, 49)).toBeNull();
  expect(sharingDenial(current, "member", 2, 50)).toBeNull();
});
