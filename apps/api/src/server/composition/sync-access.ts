import type { CoordinatorClient, SyncTokenClaims } from "../modules/sync";
import {
  createRequestTokenVerifier,
  IssueSyncTokenService,
  JoseSyncTokenCodec,
  VerifySyncTokenService,
} from "../modules/sync";
import type { AccessibleVaultRecord, VaultService } from "../modules/vault";

export function createSyncAccessFeature(config: {
  vaultService: Pick<VaultService, "getAccessibleVault">;
  coordinator: Pick<CoordinatorClient, "readSyncPause" | "resumeSync">;
  syncTokenSecret: string;
  syncTokenTtlSeconds?: number;
  accessReader?: (userId: string, vaultId: string, vault: AccessibleVaultRecord) => Promise<number>;
  accessVerifier?: (claims: SyncTokenClaims, token: string) => Promise<unknown>;
}) {
  const { codec, tokenVerifier } = createSyncTokenFeature(config);
  return {
    tokenVerifier,
    requestTokenVerifier: createRequestTokenVerifier(tokenVerifier),
    transferVerifier: createRequestTokenVerifier(new VerifySyncTokenService(codec)),
    tokenIssuer: new IssueSyncTokenService({
      vault: config.vaultService,
      signer: codec,
      pause: config.coordinator,
      ttlSeconds: config.syncTokenTtlSeconds,
      readAccess: config.accessReader,
    }),
  };
}

export function createSyncTokenFeature(config: {
  syncTokenSecret: string;
  accessVerifier?: (claims: SyncTokenClaims, token: string) => Promise<unknown>;
}) {
  const codec = new JoseSyncTokenCodec(config.syncTokenSecret);
  const tokenVerifier = new VerifySyncTokenService(codec, config.accessVerifier);
  return { codec, tokenVerifier };
}
