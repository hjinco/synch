import { rmSync } from "node:fs";
import { expect, onTestFinished, vi } from "vitest";
import * as coordinator from "../../src/server/composition/coordinator";
import { CoordinatorClient, type BlobObjectStorage } from "../../src/server/modules/sync";
import { createApiRequest } from "../helpers/api-client";
import { runVaultClient } from "../helpers/vault-client.mjs";
import { decodeDownload } from "../helpers/v3-binary";
import { shareVault } from "../helpers/v3-sharing";
import { syncDevice, testSocket, type Maintenance } from "../helpers/v3-socket";
import { bootServer, closeServer, connectSocket, decodeMessage, signUpAndCreateVault } from "./harness";

export async function setup(storage?: BlobObjectStorage) {
	const { server, wss, api, dataDir, runtime, baseUrl } = await bootServer(undefined, undefined, storage);
	onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
	onTestFinished(() => runtime.dispose());
	onTestFinished(() => closeServer(server, wss));
	const vault = await signUpAndCreateVault(api);
	const client = () => nodeDevice({ api, baseUrl }, vault.sessionCookie, vault.vaultId);
	async function otherVault() {
		const other = await api.createVault(vault);
		return nodeDevice({ api, baseUrl }, other.sessionCookie, other.vaultId);
	}
	async function setQuota(storageLimitBytes: number) {
		const coordinator = new CoordinatorClient(runtime.coordinatorNamespace);
		const response = await coordinator.applyVaultPolicy(vault.vaultId, {
			syncedVaults: 1, storageLimitBytes, maxFileSizeBytes: 0, versionHistoryRetentionDays: 1,
		});
		expect(await response.json()).toMatchObject({ applied: true });
	}
	async function invite() {
		const account = await api.signUpAccount({
			email: "member@test.invalid", password: "another correct horse battery", name: "Member",
		});
		const revoke = await shareVault(createApiRequest(baseUrl, req => fetch(req)), vault, account, runVaultClient);
		return { member: await nodeDevice({ api, baseUrl }, account.sessionCookie, vault.vaultId), revoke };
	}
	return { owner: await client(), peer: await client(), otherVault, setQuota, invite };
}

// Reuse the server's exclusive SQLite connection and its actual maintenance jobs.
export async function setupWithMaintenance(storage?: BlobObjectStorage) {
	const create = vi.spyOn(coordinator, "createCoordinatorApplication");
	try {
		const fixture = await setup(storage);
		expect(create).toHaveBeenCalledOnce();
		const [{ storageHandle }] = create.mock.calls[0];
		const { services } = create.mock.results[0].value;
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

export function nodeDevice(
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
