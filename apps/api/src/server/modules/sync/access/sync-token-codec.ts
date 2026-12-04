import type { SyncTokenClaims } from "./token";

export interface SyncTokenCodec {
	signSyncToken(claims: SyncTokenClaims): Promise<string>;
	verifySyncToken(token: string): Promise<SyncTokenClaims>;
}
