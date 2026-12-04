/** The API has already verified the token's signature, expiry and vault scope. */
export type VerifiedVaultAccess = {
	vaultId: string;
	userId: string;
	accessVersion: number;
};
export type VaultAccessDecision =
	| { ok: true }
	| { ok: false; status: 403 | 503; code: string; message: string };
export type SyncAccessSnapshot = {
	suspended: boolean;
	grants: { userId: string; accessVersion: number }[];
};
