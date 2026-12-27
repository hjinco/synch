import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "@synch/cloudflare-test/worker";
import { expect, it } from "bun:test";
import { CoordinatorSocketService } from "../../../src/deploy/runtimes/cloudflare/durable-object-service";
import { R2BlobObjectStorage } from "../../../src/deploy/runtimes/cloudflare/r2-object-storage";
import { apiRequest, initializeCoordinatorState, issueSyncToken, signUpAndCreateVault } from "../../helpers/cloudflare/api";
import { addSubscription, shareVault, verifiedAccount } from "../../helpers/cloudflare/sharing";
import { decodeDownload } from "../../helpers/v3/binary";
import { integrationChecks } from "../../helpers/v3/checks/integration";
import { verifyRestart } from "../../helpers/v3/checks/recovery";
import { socketRequest } from "../../helpers/cloudflare/socket";
import { syncDevice, testSocket, type Maintenance } from "../../helpers/v3/socket";

function client({ sessionCookie, vaultId }: { sessionCookie: string; vaultId: string }) {
	return syncDevice(apiRequest, vaultId, device => issueSyncToken(sessionCookie, vaultId, device), async token => {
		const response = await socketRequest(vaultId, token);
		expect(response.status).toBe(101);
		expect(response.headers.get("Sec-WebSocket-Protocol")).toBe("synch.v1");
		const socket = response.webSocket!;
		socket.binaryType = "arraybuffer";
		socket.accept();
		return testSocket(socket, (receive, close) => {
			socket.addEventListener("message", event => receive(event.data instanceof ArrayBuffer
				? decodeDownload(event.data) : JSON.parse(String(event.data))));
			socket.addEventListener("close", close);
		});
	});
}

async function setup() {
	const vault = await signUpAndCreateVault();
	const stub = env.SYNC_COORDINATOR.getByName(vault.vaultId);
	const maintenance: Maintenance = {
		sql: query => runInDurableObject(stub, async (_, state) => state.storage.sql.exec(query).toArray()),
		collect: () => runInDurableObject(stub, async instance => instance.runGc()),
		alarm: () => runInDurableObject(stub, async instance => instance.alarm()),
	};
	async function invite() {
		const account = await verifiedAccount();
		await addSubscription({ organizationId: vault.organizationId });
		const revoke = await shareVault(vault, account);
		return { member: await client({ vaultId: vault.vaultId, sessionCookie: account.sessionCookie }), revoke };
	}
	return {
		maintenance, invite,
		owner: await client(vault), peer: await client(vault),
		otherVault: async () => client(await signUpAndCreateVault()),
		setQuota: (storageLimitBytes: number) => initializeCoordinatorState(vault.vaultId, { storageLimitBytes }),
	};
}

integrationChecks(setup, {
	withMaintenance: setup,
	storage: R2BlobObjectStorage.prototype,
	gateway: CoordinatorSocketService.prototype,
});

it("keeps an open socket and resumes leases, writes and receipts after Durable Object eviction", async () => {
	const { owner } = await setup();
	await verifyRestart(owner, async socket => {
		await evictDurableObject(env.SYNC_COORDINATOR.getByName(owner.vaultId));
		expect(await socket.request("heartbeat")).toMatchObject({ type: "heartbeat_ack" });
		return { device: owner, socket };
	});
});
