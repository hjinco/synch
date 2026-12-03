import type { SyncTokenClaims } from "../../features/sync-access/application/dto/token";
import type { VaultService } from "../../features/vault/application";
import type { CoordinatorProxyRepository } from "../../features/sync-coordinator/adapters/outbound/durable-object-rpc/coordinator-proxy-repository";
import { createRequestTokenVerifier } from "../../features/sync-access/adapters/inbound/http/request-auth";
import { JoseSyncTokenCodec } from "../../features/sync-access/adapters/outbound/jose-sync-token-codec";
import {
	IssueSyncTokenService,
	VerifySyncTokenService,
} from "../../features/sync-access/application/services/sync-token-service";

export function createSyncAccessFeature(config: {
	vaultService: VaultService;
	coordinator: Pick<CoordinatorProxyRepository, "readSyncPause" | "resumeSync">;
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
