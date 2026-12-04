import type { SyncTokenClaims } from "./token";

export interface VerifySyncToken {
	verifySyncToken(
		token: string | null | undefined,
		expectedVaultId?: string,
	): Promise<SyncTokenClaims>;
}
