import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";

import { SharingError } from "../../../server/modules/sharing";
import {
	JoseSyncTokenCodec,
	SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
	SYNC_WEBSOCKET_PROTOCOL,
	VerifySyncTokenService,
} from "../../../server/modules/sync";
import { testId } from "../../../../test/helpers/uuid";
import type { NodeCoordinatorNamespace } from "./coordinator-namespace";
import { createNodeWebSocketUpgradeHandler } from "./websocket";

const SECRET = "test-sync-token-secret-test-sync-token-secret";

describe("createNodeWebSocketUpgradeHandler", () => {
	let server: Server | null = null;
	let closeWebSockets: (() => Promise<void>) | null = null;

	afterEach(async () => {
		await closeWebSockets?.();
		closeWebSockets = null;
		server?.closeAllConnections();
		server?.close();
		server = null;
	});

	async function startUpgradeServer(
		verifySyncToken: VerifySyncTokenService["verifySyncToken"],
		getOrCreateRuntime: NodeCoordinatorNamespace["getOrCreateRuntime"],
	) {
		server = createServer();
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") {
			throw new Error("server is not listening on a TCP port");
		}
		const baseUrl = `http://127.0.0.1:${address.port}`;
		const handler = createNodeWebSocketUpgradeHandler(
			{
				coordinatorNamespace: {
					getOrCreateRuntime,
				} as unknown as NodeCoordinatorNamespace,
				syncTokenVerifier: { verifySyncToken },
			},
			baseUrl,
		);
		server.on("upgrade", handler.handleUpgrade);
		closeWebSockets = () => handler.close(1001, "test shutdown");
		return baseUrl;
	}

	it.each([
		"not-a-uuid",
		testId("uppercase").toUpperCase(),
		"%E0%A4%A",
	])("rejects invalid vaultId %s with 400 before verifying tokens or creating a coordinator", async (rawVaultId) => {
		const verifySyncToken = vi.fn((): never => {
			throw new Error("verifier must not be called for invalid vaultId");
		});
		const getOrCreateRuntime = vi.fn((): never => {
			throw new Error("coordinator must not be created for invalid vaultId");
		});
		const baseUrl = await startUpgradeServer(verifySyncToken, getOrCreateRuntime);

		const rejected = await expectUpgradeRejection(`${baseUrl}/v1/vaults/${rawVaultId}/socket`);
		expect(rejected.status).toBe(400);
		expect(rejected.body).toEqual({
			error: "invalid_request",
			message: "invalid vault id",
		});
		expect(verifySyncToken).not.toHaveBeenCalled();
		expect(getOrCreateRuntime).not.toHaveBeenCalled();
	});

	it("rejects unauthenticated and forged upgrades before creating a coordinator", async () => {
		const codec = new JoseSyncTokenCodec(SECRET);
		const verifier = new VerifySyncTokenService(codec);
		const getOrCreateRuntime = vi.fn((): never => {
			throw new Error("coordinator must not be created without a valid sync token");
		});
		const baseUrl = await startUpgradeServer(
			(token, expectedVaultId) => verifier.verifySyncToken(token, expectedVaultId),
			getOrCreateRuntime,
		);

		const vaultId = testId("unauth-vault");
		const missing = await expectUpgradeRejection(`${baseUrl}/v1/vaults/${vaultId}/socket`, [
			SYNC_WEBSOCKET_PROTOCOL,
		]);
		expect(missing.status).toBe(401);
		expect(missing.body).toEqual({
			error: "unauthorized",
			message: "missing sync token",
		});

		const forged = await expectUpgradeRejection(`${baseUrl}/v1/vaults/${vaultId}/socket`, [
			SYNC_WEBSOCKET_PROTOCOL,
			`${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}not-a-real-jwt`,
		]);
		expect(forged.status).toBe(401);
		expect(forged.body).toEqual({
			error: "unauthorized",
			message: "invalid sync token",
		});

		expect(getOrCreateRuntime).not.toHaveBeenCalled();
	});

	it("rejects a valid token bound to another vault with 403 before creating a coordinator", async () => {
		const codec = new JoseSyncTokenCodec(SECRET);
		const verifier = new VerifySyncTokenService(codec);
		const getOrCreateRuntime = vi.fn((): never => {
			throw new Error("coordinator must not be created for a mismatched vault");
		});
		const baseUrl = await startUpgradeServer(
			(token, expectedVaultId) => verifier.verifySyncToken(token, expectedVaultId),
			getOrCreateRuntime,
		);

		const now = Math.floor(Date.now() / 1000);
		const token = await codec.signSyncToken({
			sub: "user-1",
			sid: "session-1",
			vaultId: testId("allowed-vault"),
			localVaultId: testId("local-vault"),
			displayName: "User",
			scope: "vault:sync",
			iat: now,
			exp: now + 120,
			socketExp: now + 900,
			accessVersion: 1,
		});

		const rejected = await expectUpgradeRejection(
			`${baseUrl}/v1/vaults/${testId("other-vault")}/socket`,
			[SYNC_WEBSOCKET_PROTOCOL, `${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token}`],
		);
		expect(rejected.status).toBe(403);
		expect(rejected.body).toEqual({
			error: "forbidden",
			message: "vault mismatch",
		});
		expect(getOrCreateRuntime).not.toHaveBeenCalled();
	});

	it("maps SharingError rejections from access verification to their HTTP status and JSON body", async () => {
		const getOrCreateRuntime = vi.fn((): never => {
			throw new Error("coordinator should not be opened after SharingError rejection");
		});
		const baseUrl = await startUpgradeServer(
			async () => {
				throw new SharingError(503, "sync_paused", "vault sync is temporarily paused for repair");
			},
			getOrCreateRuntime,
		);

		const rejected = await expectUpgradeRejection(
			`${baseUrl}/v1/vaults/${testId("paused-vault")}/socket`,
			[SYNC_WEBSOCKET_PROTOCOL, `${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}token`],
		);
		expect(rejected.status).toBe(503);
		expect(rejected.body).toEqual({
			error: "sync_paused",
			message: "vault sync is temporarily paused for repair",
		});
		expect(getOrCreateRuntime).not.toHaveBeenCalled();
	});
});

async function expectUpgradeRejection(
	httpUrl: string,
	protocols?: string[],
): Promise<{ status: number; body: unknown }> {
	const wsUrl = httpUrl.replace("http://", "ws://");
	const ws = protocols ? new WebSocket(wsUrl, protocols) : new WebSocket(wsUrl);
	return await new Promise((resolve, reject) => {
		ws.once("open", () => {
			ws.terminate();
			reject(new Error("expected WebSocket upgrade to be rejected"));
		});
		ws.once("unexpected-response", (_request, response) => {
			let raw = "";
			response.setEncoding("utf8");
			response.on("data", (chunk: string) => {
				raw += chunk;
			});
			response.on("end", () => {
				ws.terminate();
				resolve({
					status: response.statusCode ?? 0,
					body: raw ? JSON.parse(raw) : null,
				});
			});
		});
		ws.once("error", () => {
			// ws emits an error after unexpected-response; ignore once handled.
		});
	});
}
