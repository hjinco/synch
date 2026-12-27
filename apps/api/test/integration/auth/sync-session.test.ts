import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { expect, it, vi } from "bun:test";
import { env } from "cloudflare:workers";
import { JoseSyncTokenCodec } from "../../../src/server/modules/sync";
import { issueSyncToken, signUpAndCreateVault } from "../../helpers/cloudflare/api";
import { openSyncSocket } from "../../helpers/cloudflare/socket";
import { testId } from "../../helpers/uuid";

function socketDeadline(state: DurableObjectState) {
	return state.storage.sql.exec<{ due_at: number }>(
		"SELECT due_at FROM maintenance_jobs WHERE key = 'socket_expiry'",
	).one().due_at;
}

async function fireAlarmAt(deadline: number, alarm: () => Promise<void>) {
	const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
	try {
		await alarm();
	} finally {
		clock.mockRestore();
	}
}

it("keeps a renewed socket through its original alarm and expires it at the signed deadline", async () => {
	const { sessionCookie, vaultId } = await signUpAndCreateVault();
	const { token } = await issueSyncToken(sessionCookie, vaultId, testId("extend"));
	const codec = new JoseSyncTokenCodec(env.SYNC_TOKEN_SECRET);
	const claims = await codec.verifySyncToken(token);
	const short = await codec.signSyncToken({ ...claims, socketExp: claims.exp });
	const { request, closed } = await openSyncSocket(vaultId, short);
	expect(await request({
		type: "hello", requestId: "hello", lastKnownCursor: 0, clientType: "cli", clientVersion: "99.0.0",
	})).toMatchObject({ type: "hello_ack" });

	// A shorter credential cannot roll back a successful renewal.
	for (const credential of [token, short]) {
		const ack = await request({ type: "reauthenticate", token: credential, requestId: "renew" });
		expect(ack).toMatchObject({ type: "reauthenticated", reauthenticateAfterMs: expect.any(Number) });
	}
	await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (instance, state) => {
		expect(state.getWebSockets()[0].deserializeAttachment()).toMatchObject({
			client: { type: "cli", version: "99.0.0" },
		});
		expect(socketDeadline(state)).toBe(claims.exp * 1000);
		await fireAlarmAt(socketDeadline(state), () => instance.alarm());
		expect(socketDeadline(state)).toBe(claims.socketExp * 1000);
		await fireAlarmAt(socketDeadline(state), () => instance.alarm());
	});
	expect((await closed).code).toBe(1012);
});

it("expires idle hibernatable sockets through the persisted deadline", async () => {
	const { sessionCookie, vaultId } = await signUpAndCreateVault();
	const { token } = await issueSyncToken(sessionCookie, vaultId, testId("idle"));
	const { closed } = await openSyncSocket(vaultId, token);
	await runInDurableObject(env.SYNC_COORDINATOR.getByName(vaultId), async (instance, state) => {
		const deadline = socketDeadline(state);
		expect(deadline).toBeGreaterThan(Date.now());
		expect(deadline).toBeLessThanOrEqual(Date.now() + 900_000);
		await fireAlarmAt(deadline, () => instance.alarm());
	});
	expect((await closed).code).toBe(1012);
});
