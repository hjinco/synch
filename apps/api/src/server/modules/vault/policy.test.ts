import { describe, expect, it } from "vitest";

import {
	canAccessVault,
	canRequestVaultDeletion,
	type VaultAuthorizationFacts,
} from "./policy";

const activeMember: VaultAuthorizationFacts = {
	vault: { organizationId: "org-1", deleted: false },
	vaultMembership: { status: "active" },
	organizationRole: "member",
};

describe("vault authorization policy", () => {
	it("allows an active organization member with completed key enrollment to access", () => {
		expect(canAccessVault(activeMember)).toBe(true);
		expect(canRequestVaultDeletion(activeMember)).toBe(false);
	});

	it("allows organization owners and admins to manage before key enrollment", () => {
		for (const role of ["owner", "admin"]) {
			const facts = {
				...activeMember,
				organizationRole: role,
				vaultMembership: null,
			} satisfies VaultAuthorizationFacts;

			expect(canRequestVaultDeletion(facts)).toBe(true);
		}
	});

	it("allows an organization owner to manage without key enrollment", () => {
		const facts = {
			...activeMember,
			vaultMembership: null,
			organizationRole: "owner",
		} satisfies VaultAuthorizationFacts;

		expect(canAccessVault(facts)).toBe(false);
		expect(canRequestVaultDeletion(facts)).toBe(true);
	});

	it("allows the owner to repeat a deletion while denying access", () => {
		const facts = {
			...activeMember,
			vault: { organizationId: "org-1", deleted: true },
			vaultMembership: { status: "active" },
			organizationRole: "owner",
		} satisfies VaultAuthorizationFacts;

		expect(canAccessVault(facts)).toBe(false);
		expect(canRequestVaultDeletion(facts)).toBe(true);
	});
});
