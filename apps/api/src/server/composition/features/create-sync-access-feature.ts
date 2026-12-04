import type { CoordinatorClient, SyncTokenClaims } from "../../modules/sync";
import {
	createRequestTokenVerifier,
	IssueSyncTokenService,
	JoseSyncTokenCodec,
	VerifySyncTokenService,
} from "../../modules/sync";
import type { VaultService } from "../../modules/vault";

export function createSyncAccessFeature(config: {
	vaultService: VaultService;
	coordinator: Pick<CoordinatorClient, "readSyncPause" | "resumeSync">;
	syncTokenSecret: string;
	syncTokenTtlSeconds?: number;
	accessReader?: (userId: string, vaultId: string) => Promise<number>;
	accessVerifier?: (claims: SyncTokenClaims, token: string) => Promise<unknown>;
}) {
	const { codec, tokenVerifier } = createSyncTokenFeature(config);
	return {
		tokenVerifier,
		requestTokenVerifier: createRequestTokenVerifier(tokenVerifier),
		tokenIssuer: new IssueSyncTokenService(
			config.vaultService,
			codec,
			config.coordinator,
			config.syncTokenTtlSeconds,
			config.accessReader,
			config.coordinator,
		),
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
