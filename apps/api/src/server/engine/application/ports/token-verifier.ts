export type VerifiedSocketClaims = {
  accessVersion?: number;
  sub: string;
  sid: string;
  socketExp: number;
  vaultId: string;
  localVaultId: string;
  displayName: string;
  exp: number;
};

export interface SyncTokenVerifier {
  verifySyncToken(
    token: string | null | undefined,
    expectedVaultId?: string,
  ): Promise<VerifiedSocketClaims>;
}
