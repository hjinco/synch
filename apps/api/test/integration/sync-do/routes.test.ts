import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { describe, expect, it } from "bun:test";
import {
	apiRequest,
	asUser,
	expectStatus,
	issueSyncToken,
	postJson,
	signUpAndCreateVault,
} from "../../helpers/cloudflare/api";
import { openSyncSocket } from "../../helpers/cloudflare/socket";
import { testId } from "../../helpers/uuid";
import { createAuthorizedSyncSession } from "./helpers";

describe("sync durable object route integration", () => {
	it("auto-responds to the fixed heartbeat and still handles legacy request IDs", async () => {
		const { primary, stub, token } = await createAuthorizedSyncSession(testId("heartbeat-device"));
		const { request } = await openSyncSocket(primary.vaultId, token, "bearer");
		for (const requestId of ["sync-request-2", "heartbeat"]) {
			const reply = await request({ type: "heartbeat", requestId });
			expect(reply).toEqual({ type: "heartbeat_ack", requestId });
			// Both paths return the same JSON. Only the runtime stamps automatic replies.
			const autoResponded = await runInDurableObject(stub, async (_instance, state) => {
				const [server] = state.getWebSockets();
				return state.getWebSocketAutoResponseTimestamp(server) !== null;
			});
			expect(autoResponded).toBe(requestId === "heartbeat");
		}
	});

	it("trims vault names and sync token identifiers", async () => {
		const vault = await signUpAndCreateVault(" Notes ");
		expect(vault.vaultName).toBe("Notes");

		const token = await issueSyncToken(vault.sessionCookie, ` ${vault.vaultId} `, ` ${testId("device")} `);
		expect(token.vaultId).toBe(vault.vaultId);
		expect(token.localVaultId).toBe(testId("device"));
	});

	it("rejects an invalid local vault ID before issuing a token", async () => {
		const vault = await signUpAndCreateVault();
		await expectStatus(asUser(vault).post("/v1/sync/token", {
			vaultId: vault.vaultId, localVaultId: "not-a-uuid",
		}), 400);
	});

	it("rejects a sync token that targets a different vault", async () => {
		const { vaultId } = await signUpAndCreateVault();
		const other = await signUpAndCreateVault();
		const { token } = await issueSyncToken(other.sessionCookie, other.vaultId, testId("other"));
		await expectStatus(apiRequest(`/v1/vaults/${vaultId}/socket`, {
			headers: { authorization: `Bearer ${token}` },
		}), 403);
	});

	it("does not expose sync coordinator control APIs over HTTP", async () => {
		const { sessionCookie, vaultId } = await signUpAndCreateVault();
		const { token } = await issueSyncToken(sessionCookie, vaultId, testId("local-vault-a"));
		const headers = { authorization: `Bearer ${token}` };
		for (const [path, init] of [
			["changes?since=0", { headers }],
			["cursor/ack", postJson({ cursor: 0 }, headers)],
			["entries/entry-1/history", { headers }],
			["entries/entry-1/restore", postJson({ versionId: testId("version-1") }, headers)],
		] as const) {
			const response = await apiRequest(`/v1/vaults/${vaultId}/${path}`, init);
			expect(response.status, path).toBe(404);
		}
	});
});
