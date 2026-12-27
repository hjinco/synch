import { expect, vi } from "bun:test";
import * as coordinator from "../../src/server/composition/coordinator";
import { CoordinatorClient, type BlobObjectStorage } from "../../src/server/modules/sync";
import { createApiRequest } from "../helpers/api-client";
import { runVaultClient } from "../helpers/vault-client.mjs";
import { decodeDownload } from "../helpers/v3/binary";
import { createSharingClient } from "../helpers/sharing";
import { syncDevice, testSocket, type Maintenance } from "../helpers/v3/socket";
import { deferServerCleanup, testCleanup, bootServer, connectSocket, decodeMessage, signUpAndCreateVault } from "./harness";

export async function setup(storage?: BlobObjectStorage, cleanup = testCleanup()) {
	const { server, api, dataDir, runtime, baseUrl } = await bootServer(undefined, undefined, storage);
	deferServerCleanup(cleanup, { dataDir, runtime, server });
	const vault = await signUpAndCreateVault(api);
	const client = () => bunDevice({ api, baseUrl }, vault.sessionCookie, vault.vaultId);
	async function otherVault() {
		const other = await api.createVault(vault);
		return bunDevice({ api, baseUrl }, other.sessionCookie, other.vaultId);
	}
	async function setQuota(storageLimitBytes: number) {
		const coordinator = new CoordinatorClient(runtime.coordinatorNamespace);
		const response = await coordinator.applyVaultPolicy(vault.vaultId, {
			syncedVaults: 1, storageLimitBytes, versionHistoryRetentionDays: 1,
		});
		expect(await response.json()).toMatchObject({ applied: true });
	}
	async function invite() {
		const account = await api.signUpAccount({
			email: "member@test.invalid", password: "another correct horse battery", name: "Member",
		});
		const { shareVault } = createSharingClient(api.asUser, runVaultClient);
		const revoke = await shareVault(vault, account);
		return { member: await bunDevice({ api, baseUrl }, account.sessionCookie, vault.vaultId), revoke };
	}
	return { owner: await client(), peer: await client(), otherVault, setQuota, invite };
}

// Reuse the server's exclusive SQLite connection and its actual maintenance jobs.
export async function setupWithMaintenance(storage?: BlobObjectStorage, cleanup = testCleanup()) {
	const create = vi.spyOn(coordinator, "createCoordinatorApplication");
	try {
		const fixture = await setup(storage, cleanup);
		expect(create).toHaveBeenCalledOnce();
		const [{ storageHandle }] = create.mock.calls[0];
		const result = create.mock.results[0];
		if (result.type !== "return") throw new Error("Coordinator creation did not return");
		const { services } = result.value;
		const maintenance: Maintenance = {
			sql: async query => storageHandle.exec(query).toArray(),
			collect: () => services.runGc(),
			alarm: () => services.handleAlarm(),
		};
		return { ...fixture, maintenance };
	} finally {
		create.mockRestore();
	}
}

export function bunDevice(
	{ baseUrl, api }: Pick<Awaited<ReturnType<typeof bootServer>>, "baseUrl" | "api">,
	sessionCookie: string, vaultId: string, deviceId?: string,
) {
	const request = createApiRequest(baseUrl, req => fetch(req));
	return syncDevice(request, vaultId, device => api.issueSyncToken(sessionCookie, vaultId, device), async token => {
		const socket = await connectSocket(baseUrl, vaultId, token);
		expect(socket.protocol).toBe("synch.v1");
		socket.binaryType = "arraybuffer";
		return testSocket(socket, (receive, close) => {
			socket.on("message", data => receive(data instanceof ArrayBuffer ? decodeDownload(data) : decodeMessage(data)));
			socket.on("close", (code, reason) => close({ code, reason: reason.toString() }));
		});
	}, deviceId);
}
