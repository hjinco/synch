import { describe, expect, it, vi } from "vitest";

import { getSubscriptionPlanPolicy } from "../subscription";

import { VaultApplicationError } from "./errors";
import { createVault, type CreateVaultDependencies } from "./create-vault";

const INITIAL_WRAPPER = {
  kind: "password" as const,
  envelope: {
    version: 1,
    keyVersion: 1,
    kdf: {
      name: "argon2id",
      memoryKiB: 65_536,
      iterations: 3,
      parallelism: 1,
      salt: "MDEyMzQ1Njc4OWFiY2RlZg==",
    },
    wrap: {
      algorithm: "aes-256-gcm",
      nonce: "AAECAwQFBgcICQoL",
      ciphertext: "c3luY2h2YXVsdC13cmFwcGVkLXZhdWx0LWtleS12MS10ZXN0LWNpcGhlcnRleHQh",
    },
  },
};

function setup() {
  const store = {
    readDefaultOrganizationIdForUser: vi.fn(async (): Promise<string | null> => "org-1"),
    countVaultsForOrganization: vi.fn(async () => 0),
    vaultNameExistsForOrganization: vi.fn(async () => false),
    createVaultForUser: vi.fn(async () => ({
      id: "vault-1",
      organizationId: "org-1",
      name: "Personal",
      activeKeyVersion: 1,
      createdAt: new Date("2026-04-22T00:00:00.000Z"),
      deletedAt: null,
      purgeStatus: null,
      purgeError: null,
    })),
  } satisfies CreateVaultDependencies["store"];
  const policyReader = {
    readOrganizationPolicy: vi.fn(async () => getSubscriptionPlanPolicy("free")),
  };
  return { store, policyReader, canCreateInOrganization: vi.fn(async () => true) };
}

describe("createVault", () => {
  it("rejects creation outside a managed organization before reading quota", async () => {
    const deps = setup();
    deps.canCreateInOrganization.mockResolvedValueOnce(false);
    await expect(
      createVault(deps, "user-1", "Work", INITIAL_WRAPPER, "org-2"),
    ).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(deps.policyReader.readOrganizationPolicy).not.toHaveBeenCalled();
    expect(deps.store.createVaultForUser).not.toHaveBeenCalled();
  });

  it("passes the vault name through to the mutation store", async () => {
    const deps = setup();

    const created = await createVault(deps, "user-1", "Personal", INITIAL_WRAPPER);

    expect(created.id).toBe("vault-1");
    expect(deps.store.createVaultForUser).toHaveBeenCalledWith(
      "user-1",
      "org-1",
      "Personal",
      INITIAL_WRAPPER,
      1,
    );
  });

  it("returns a typed error when no organization is available", async () => {
    const deps = setup();
    deps.store.readDefaultOrganizationIdForUser.mockResolvedValueOnce(null);

    await expect(createVault(deps, "user-1", "Personal", INITIAL_WRAPPER)).rejects.toBeInstanceOf(
      VaultApplicationError,
    );
    expect(deps.store.createVaultForUser).not.toHaveBeenCalled();
  });

  it("preserves zero-limit plans as unlimited", async () => {
    const deps = setup();
    deps.store.countVaultsForOrganization.mockResolvedValueOnce(10);
    deps.policyReader.readOrganizationPolicy.mockResolvedValueOnce(
      getSubscriptionPlanPolicy("self_hosted"),
    );

    await expect(createVault(deps, "user-1", "Work", INITIAL_WRAPPER)).resolves.toMatchObject({
      id: "vault-1",
    });
    expect(deps.store.createVaultForUser).toHaveBeenCalled();
  });
});
