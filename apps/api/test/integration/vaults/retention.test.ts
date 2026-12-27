import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "bun:test";

import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import { getSubscriptionPlanPolicy } from "../../../src/server/modules/subscription/policy";
import { FREE_VAULT_INACTIVITY_DELETE_AFTER_MS } from "../../../src/server/modules/vault/policy";
import { createPurgeJobStore } from "../../../src/server/modules/vault/storage/purge-jobs";
import type { VaultRetentionEmailMessage } from "../../../src/server/modules/vault";
import {
	RunVaultRetentionService,
	VaultPurgeService,
} from "../../../src/server/modules/vault";
import {
	CloudflareVaultRetentionEmailQueue,
} from "../../../src/deploy/runtimes/cloudflare/retention-queue";
import { createVaultStore } from "../../../src/server/modules/vault/storage";
import { signUpAndCreateVault } from "../../helpers/cloudflare/api";
import { deliverQueueMessage, recordingEmail, recordingQueue } from "../../helpers/cloudflare/bindings";

function freeRetentionService(
	repository: ReturnType<typeof createVaultStore>,
	purge: Pick<VaultPurgeService, "attempt">,
) {
	return new RunVaultRetentionService(
		repository,
		{ readOrganizationPolicy: async () => getSubscriptionPlanPolicy("free") },
		purge,
	);
}

async function backdateVault(vaultId: string, createdAt: number) {
	await env.DB.prepare("UPDATE vault SET created_at = ? WHERE id = ?")
		.bind(createdAt, vaultId)
		.run();
}

describe("vault inactivity retention integration", () => {
	it("deletes an inactive free vault and emails the owner afterwards", async () => {
		const fixture = await signUpAndCreateVault("Inactive free vault");
		const now = Date.now();
		await backdateVault(fixture.vaultId, now - FREE_VAULT_INACTIVITY_DELETE_AFTER_MS);

		const repository = createVaultStore(createDb(env.DB));
		const notices = recordingQueue<VaultRetentionEmailMessage>();
		const jobs = createPurgeJobStore(createDb(env.DB));
		const purgeVault = vi.fn(async () => {});
		const worker = new VaultPurgeService(jobs, { purgeVault }, new CloudflareVaultRetentionEmailQueue(notices));
		await freeRetentionService(repository, worker).run(now);
		expect(purgeVault).toHaveBeenCalledWith(fixture.vaultId);
		const purged = await env.DB.prepare("SELECT id FROM vault WHERE id = ?")
			.bind(fixture.vaultId)
			.first();
		expect(purged).toBeNull();

		expect(notices.send).toHaveBeenCalledTimes(1);
		const email = recordingEmail();
		await deliverQueueMessage(notices.send.mock.calls[0][0], {
			...env, EMAIL: email, AUTH_EMAIL_FROM: "Synch <noreply@synch.run>",
		});
		expect(email.sent).toMatchObject([{ to: fixture.email }]);
	});

	it("keeps a vault that has synced content inside the inactivity window", async () => {
		const fixture = await signUpAndCreateVault("Recently synced vault");
		const now = Date.now();
		await backdateVault(fixture.vaultId, now - FREE_VAULT_INACTIVITY_DELETE_AFTER_MS);
		await env.DB.prepare(
			`INSERT INTO vault_sync_status (vault_id, last_commit_at, last_flushed_at, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT (vault_id) DO UPDATE SET last_commit_at = excluded.last_commit_at`,
		)
			.bind(fixture.vaultId, now, now, now, now)
			.run();

		const repository = createVaultStore(createDb(env.DB));
		await freeRetentionService(repository, { attempt: vi.fn() }).run(now);
		const kept = await env.DB.prepare("SELECT deleted_at FROM vault WHERE id = ?")
			.bind(fixture.vaultId)
			.first<{ deleted_at: number | null }>();
		expect(kept?.deleted_at).toBeNull();
	});
});
