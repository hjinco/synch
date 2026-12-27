import { testId } from "../../helpers/uuid";
import { env } from "cloudflare:workers";
import { describe, expect, it, onTestFinished, vi } from "bun:test";
import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import * as schema from "../../../src/server/db/d1";
import { createSharingStore } from "../../../src/server/modules/sharing/storage";
import community from "../../../src/deploy/targets/cloudflare-community/worker";
import managed from "../../../src/deploy/targets/cloudflare-managed/worker";
import { SHARING_REFRESH_CRON } from "../../../src/deploy/runtimes/cloudflare/sharing-refresh";
import { createScheduledController } from "@synch/cloudflare-test/worker";
import { coordinatorResponses, unavailableCoordinator } from "../../helpers/cloudflare/bindings";
import { addOrganizationMember } from "../../helpers/cloudflare/sharing";
import { openSyncSocket } from "../../helpers/cloudflare/socket";
import { issueSyncToken, signUpAccount, signUpAndCreateVault } from "../../helpers/cloudflare/api";

describe("scheduled sharing refresh", () => {
	it.each([true, false])("retries durable revocations without a management request (self-hosted=%s)", async (selfHosted) => {
		const owner = await signUpAndCreateVault();
		const member = await signUpAccount();
		const db = createDb(env.DB);
		await addOrganizationMember(owner.organizationId, member.userId);
		await db.insert(schema.vaultMembership).values({
			vaultId: owner.vaultId, userId: member.userId, status: "active",
		});
		const { token } = await issueSyncToken(member.sessionCookie, owner.vaultId, testId("member-device"));
		const { request, closed } = await openSyncSocket(owner.vaultId, token);
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		onTestFinished(() => log.mockRestore());
		const store = createSharingStore(db);
		await store.removeOrganizationMember(owner.organizationId, member.userId);
		const tasks = await store.refreshes();
		expect(tasks).toHaveLength(1);
		const worker = selfHosted ? community : managed;
		const controller = createScheduledController({ cron: SHARING_REFRESH_CRON });
		await worker.scheduled(controller, { ...env, SYNC_COORDINATOR: unavailableCoordinator });
		expect(await store.refreshes()).toEqual(tasks);
		const heartbeat = await request({ type: "heartbeat", requestId: "during-outage" });
		expect(heartbeat).toMatchObject({ type: "heartbeat_ack", requestId: "during-outage" });
		await worker.scheduled(controller, env);
		expect((await closed).code).toBe(1012);
		expect(await store.refreshes()).toEqual([]);
	});

	it("drains a backlog larger than 100 sharing_refresh rows across multiple batches in one scheduled tick", async () => {
		const owner = await signUpAndCreateVault();
		const db = createDb(env.DB);
		const store = createSharingStore(db);
		const vaultIds = Array.from({ length: 120 }, () => crypto.randomUUID());
		for (let i = 0; i < vaultIds.length; i += 20) {
			const chunk = vaultIds.slice(i, i + 20);
			await db.insert(schema.vault).values(
				chunk.map((id, offset) => ({
					id,
					organizationId: owner.organizationId,
					name: `backlog-${i + offset}`,
					activeKeyVersion: 1,
				})),
			);
			await db.insert(schema.sharingRefresh).values(
				chunk.map((vaultId, offset) => ({
					vaultId,
					revision: `rev-${i + offset}`,
					createdAt: i + offset,
				})),
			);
		}
		expect(await store.refreshes()).toHaveLength(100);

		const refreshed: string[] = [];
		const controller = createScheduledController({ cron: SHARING_REFRESH_CRON });
		await community.scheduled(controller, {
			...env,
			SYNC_COORDINATOR: coordinatorResponses(vaultId => {
				refreshed.push(vaultId);
				return new Response(null, { status: 204 });
			}),
		});

		expect(refreshed.sort()).toEqual(vaultIds.sort());
		expect(await store.refreshes()).toEqual([]);
	});
});
