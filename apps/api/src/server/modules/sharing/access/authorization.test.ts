import { expect, it } from "vitest";
import { getSubscriptionPlanPolicy } from "../../subscription";
import { SharingAuthorization } from "./authorization";
import { SharingAccess } from "./sync";

const policies = { readOrganizationPolicy: async () => getSubscriptionPlanPolicy("plus") };
function access(status: string) {
  const store = {
    membership: async () => ({ organizationId: "org", userId: "member", role: "member" }),
    vault: async () => ({
      id: "vault",
      organizationId: "org",
      name: "Team",
      activeKeyVersion: 1,
      sharedAt: new Date(0),
    }),
    grant: async () => ({ userId: "member", status, isCreator: false, accessVersion: 3 }),
  };
  return {
    management: new SharingAuthorization(store, policies),
    sync: new SharingAccess(store, policies),
  };
}

it.each(["pending_key", "revoked"])(
  "allows key setup but rejects sync for a %s grant",
  async (status) => {
    const { management, sync } = access(status);
    await expect(management.requireVault("member", "vault", "key-setup")).resolves.toMatchObject({
      grant: { status: "pending_key" },
    });
    await expect(management.requireVault("member", "vault")).rejects.toMatchObject({ status: 403 });
    await expect(sync.require("member", "vault")).rejects.toMatchObject({
      code: "vault_access_denied",
    });
  },
);

it("returns the current access version for enrolled members", async () => {
  await expect(access("active").sync.require("member", "vault")).resolves.toBe(3);
});
