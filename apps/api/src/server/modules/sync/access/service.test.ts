import { describe, expect, it, vi } from "vitest";

import { IssueSyncTokenService } from "./service";
import type { SyncTokenClaims } from "./token";

function accessibleVault() {
	return {
		id: "vault-1",
		organizationId: "org-1",
		name: "Vault",
		activeKeyVersion: 1,
		createdAt: new Date(0),
		deletedAt: null,
		purgeStatus: null,
		purgeError: null,
	};
}

describe("IssueSyncTokenService", () => {
	it("issues a token for an accessible vault", async () => {
		const vaultService = {
			getAccessibleVault: vi.fn(async () => accessibleVault()),
		};
		const signer = {
			signSyncToken: vi.fn(async (_claims: SyncTokenClaims) => "token"),
		};
		const pauseReader = { readSyncPause: vi.fn(async () => null) };
		const useCase = new IssueSyncTokenService({
			vault: vaultService,
			signer,
			pause: pauseReader,
			ttlSeconds: 120,
		});

		await expect(
			useCase.issueSyncToken({
				userId: "user-1",
				vaultId: "vault-1",
				localVaultId: "local-vault-1",
				displayName: "Ada",
			}),
		).resolves.toMatchObject({
			token: "token",
			vaultId: "vault-1",
			localVaultId: "local-vault-1",
			syncFormatVersion: 2,
		});
		expect(signer.signSyncToken).toHaveBeenCalledWith(
			expect.objectContaining({
				sub: "user-1",
				vaultId: "vault-1",
				localVaultId: "local-vault-1",
				displayName: "Ada",
				scope: "vault:sync",
			}),
		);
	});

	it("rejects issuing a token for a vault the caller cannot access", async () => {
		const vaultService = {
			getAccessibleVault: vi.fn(async () => null),
		};
		const signer = { signSyncToken: vi.fn(async () => "token") };
		const pauseReader = { readSyncPause: vi.fn(async () => null) };
		const useCase = new IssueSyncTokenService({ vault: vaultService, signer, pause: pauseReader });

		await expect(
			useCase.issueSyncToken({
				userId: "user-1",
				vaultId: "vault-foreign",
				localVaultId: "local-vault-1",
				displayName: "Ada",
			}),
		).rejects.toMatchObject({ code: "vault_access_denied" });
		expect(signer.signSyncToken).not.toHaveBeenCalled();
	});

	it("rejects token issuance while the vault is paused", async () => {
		const vaultService = {
			getAccessibleVault: vi.fn(async () => accessibleVault()),
		};
		const signer = { signSyncToken: vi.fn(async () => "token") };
		const pauseReader = {
			readSyncPause: vi.fn(async () => ({
				pausedAt: 1,
				reason: "staged blob remained staged for at least one hour",
			})),
		};
		const useCase = new IssueSyncTokenService({ vault: vaultService, signer, pause: pauseReader });

		await expect(
			useCase.issueSyncToken({
				userId: "user-1",
				vaultId: "vault-1",
				localVaultId: "local-vault-1",
				displayName: "Ada",
			}),
		).rejects.toMatchObject({ code: "sync_paused" });
		expect(signer.signSyncToken).not.toHaveBeenCalled();
	});
});

it("checks live access before allowing an explicit server resume", async () => {
	const vaultService = { getAccessibleVault: vi.fn(async () => accessibleVault()) };
	const signer = { signSyncToken: vi.fn(async () => "token") };
	const pauseReader = { readSyncPause: vi.fn(async () => ({ pausedAt: 1, reason: "manual: pause" })) };
	const resumer = { resumeSync: vi.fn(async () => {}) };
	const accessReader = vi.fn(async () => {
		throw new Error("membership revoked");
	});
	const issuer = new IssueSyncTokenService({
		vault: vaultService,
		signer,
		pause: { ...pauseReader, ...resumer },
		readAccess: accessReader,
	});
	await expect(
		issuer.issueSyncToken({
			userId: "user-1",
			vaultId: "vault-1",
			localVaultId: "device",
			displayName: "User",
			resumeSync: true,
		}),
	).rejects.toThrow("membership revoked");
	expect(resumer.resumeSync).not.toHaveBeenCalled();
	expect(signer.signSyncToken).not.toHaveBeenCalled();
});

it("rechecks the pause after a requested resume before signing", async () => {
	const pause = {
		readSyncPause: vi.fn(async () => ({ pausedAt: 1, reason: "repair" })),
		resumeSync: vi.fn(async () => {}),
	};
	const signer = { signSyncToken: vi.fn(async () => "token") };
	const issuer = new IssueSyncTokenService({
		vault: { getAccessibleVault: async () => accessibleVault() },
		pause,
		signer,
	});
	await expect(
		issuer.issueSyncToken({
			userId: "user-1",
			vaultId: "vault-1",
			localVaultId: "device",
			displayName: "User",
			resumeSync: true,
		}),
	).rejects.toMatchObject({ code: "sync_paused" });
	expect(pause.resumeSync).toHaveBeenCalledWith("vault-1");
	expect(pause.readSyncPause).toHaveBeenCalledTimes(2);
	expect(signer.signSyncToken).not.toHaveBeenCalled();
});
