import { expect, it, vi } from "vitest";
import { deleteVault } from "./delete-vault";

function setup(role: string) {
  const job = {
    vaultId: "vault-1",
    attempt: 1,
    availableAt: Date.now(),
    status: "running" as const,
    purgedAt: null,
    lastError: null,
    notice: null,
  };
  const store = {
    readVaultAuthorizationFacts: async () => ({
      vault: { organizationId: "org-1", deleted: false },
      vaultMembership: { status: "active" },
      organizationRole: role,
    }),
    beginVaultDeletion: vi.fn(async () => ({ job, status: "running" as const })),
  };
  return { store, purge: { attempt: vi.fn(async () => "deleted" as const) } };
}

it("leaves the vault untouched when a member cannot manage it", async () => {
  const deps = setup("member");
  await expect(deleteVault(deps, "user-1", "vault-1")).rejects.toMatchObject({ code: "forbidden" });
  expect(deps.store.beginVaultDeletion).not.toHaveBeenCalled();
  expect(deps.purge.attempt).not.toHaveBeenCalled();
});

it("runs the reserved first attempt before returning", async () => {
  const deps = setup("owner");
  await expect(deleteVault(deps, "user-1", "vault-1")).resolves.toMatchObject({
    deletionStatus: "deleted",
  });
  expect(deps.purge.attempt).toHaveBeenCalledWith(
    expect.objectContaining({ vaultId: "vault-1", attempt: 1 }),
  );
});
