import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";

import { testId } from "../helpers/uuid";
import { bootServer, closeServer, connectSocket, decodeMessage, sendHello, signUpAndCreateVault } from "./harness";

describe("self-hosted Node runtime: WebSocket upgrade authentication", () => {
	it("does not create vault SQLite databases on disk for rejected WebSocket upgrades", async () => {
		const { dataDir, runtime, server, wss, baseUrl, api } = await bootServer();
		onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
		onTestFinished(() => runtime.dispose());
		onTestFinished(() => closeServer(server, wss));

		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("legit-device"));
		const phantomVaultId = testId("phantom-vault");
		const mismatchVaultId = testId("mismatch-vault");

		await expect(connectSocket(baseUrl, "not-a-uuid", token)).rejects.toThrow("Unexpected server response: 400");
		await expect(connectSocket(baseUrl, phantomVaultId, "forged-token")).rejects.toThrow("Unexpected server response: 401");
		await expect(connectSocket(baseUrl, mismatchVaultId, token)).rejects.toThrow("Unexpected server response: 403");

		expect(existsSync(path.join(dataDir, "vaults", "not-a-uuid.sqlite"))).toBe(false);
		expect(existsSync(path.join(dataDir, "vaults", `${phantomVaultId}.sqlite`))).toBe(false);
		expect(existsSync(path.join(dataDir, "vaults", `${mismatchVaultId}.sqlite`))).toBe(false);

		const socket = await connectSocket(baseUrl, vaultId, token);
		onTestFinished(() => socket.terminate());
		await sendHello(socket, "valid-hello");
		expect(existsSync(path.join(dataDir, "vaults", `${vaultId}.sqlite`))).toBe(true);
	});

	it("requires a supported client release before acknowledging a Node sync socket", async () => {
		const { dataDir, runtime, server, wss, baseUrl, api } = await bootServer();
		onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
		onTestFinished(() => runtime.dispose());
		onTestFinished(() => closeServer(server, wss));

		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("release-device"));
		for (const client of [{}, { clientType: "obsidian-plugin", clientVersion: "0.7.0" }]) {
			const socket = await connectSocket(baseUrl, vaultId, token);
			onTestFinished(() => socket.terminate());
			const messages: unknown[] = [];
			socket.on("message", message => messages.push(decodeMessage(message)));
			const closed = new Promise<{ code: number; reason: string }>(resolve =>
				socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })));
			socket.send(JSON.stringify({ type: "hello", requestId: "hello", lastKnownCursor: 0, ...client }));
			expect(await closed).toEqual({ code: 4406, reason: "update_required" });
			expect(messages).toEqual("clientType" in client ? [] : [
				expect.objectContaining({ type: "session_error", code: "sync_paused" }),
			]);
		}
	});

	it("rejects WebSocket reconnects to a paused vault with 503", async () => {
		const { dataDir, runtime, server, wss, baseUrl, api } = await bootServer();
		onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
		onTestFinished(() => runtime.dispose());
		onTestFinished(() => closeServer(server, wss));

		const { sessionCookie, vaultId } = await signUpAndCreateVault(api);
		const { token } = await api.issueSyncToken(sessionCookie, vaultId, testId("pause-device"));
		const socket = await connectSocket(baseUrl, vaultId, token);
		onTestFinished(() => socket.terminate());

		const closed = new Promise<number>((resolve) => socket.once("close", resolve));
		const coordinator = runtime.coordinatorNamespace.getByName(vaultId);
		const paused = await coordinator.fetch(
			new Request(`http://internal/internal/v1/vaults/${vaultId}/sync-pause`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ reason: "test" }),
			}),
		);
		expect(paused.status).toBe(200);
		expect(await closed).toBe(1013);
		await expect(connectSocket(baseUrl, vaultId, token)).rejects.toThrow("Unexpected server response: 503");
	});
});
