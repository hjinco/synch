import { expect, it, vi } from "vitest";
import { deleteVault } from "./delete-vault";

function setup(role: string) {
	const store = {
		readVaultAuthorizationFacts: async () => ({
			vault: { organizationId: "org-1", deleted: false },
			vaultMembership: { status: "active" },
			organizationRole: role,
		}),
		markVaultDeletionQueued: vi.fn(async () => true),
		markVaultDeletionQueueFailed: vi.fn(async () => {}),
	};
	return { store, purgeQueue: { enqueueVaultPurge: vi.fn(async () => {}) } };
}

it("leaves the vault untouched when a member cannot manage it", async () => {
	const deps = setup("member");
	await expect(deleteVault(deps, "user-1", "vault-1")).rejects.toMatchObject({ code: "forbidden" });
	expect(deps.store.markVaultDeletionQueued).not.toHaveBeenCalled();
	expect(deps.purgeQueue.enqueueVaultPurge).not.toHaveBeenCalled();
});

it("records an enqueue failure and propagates it", async () => {
	const deps = setup("owner");
	const error = new Error("queue unavailable");
	deps.purgeQueue.enqueueVaultPurge.mockRejectedValueOnce(error);
	await expect(deleteVault(deps, "user-1", "vault-1")).rejects.toBe(error);
	expect(deps.store.markVaultDeletionQueueFailed).toHaveBeenCalledWith("vault-1", error.message);
});
