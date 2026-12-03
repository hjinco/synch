import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { createDb } from "../../src/deploy/runtimes/cloudflare/app-db";
import { getSubscriptionPlanPolicy } from "../../src/server/features/subscription/domain/policy";
import { FREE_VAULT_INACTIVITY_DELETE_AFTER_MS } from "../../src/server/features/vault/domain/policy";
import { VaultPurgeConsumer } from "../../src/server/features/vault/adapters/inbound/queue/purge-consumer";
import { VaultRetentionEmailConsumer } from "../../src/server/features/vault/adapters/inbound/queue/retention-email-consumer";
import {
	CloudflareVaultPurgeQueue,
} from "../../src/deploy/runtimes/cloudflare/purge-queue";
import type { VaultPurgeMessage, VaultRetentionEmailMessage } from "../../src/server/features/vault/application";
import {
	RunVaultRetentionService,
	VaultPurgeService,
} from "../../src/server/features/vault/application/services/vault-lifecycle-service";
import {
	CloudflareVaultRetentionEmailQueue,
} from "../../src/deploy/runtimes/cloudflare/retention-queue";
import { DrizzleVaultStore } from "../../src/server/features/vault/adapters/outbound/drizzle-vault-store";
import { EmailRetentionNotificationSender } from "../../src/server/features/vault/adapters/outbound/email-retention-notification-sender";
import { signUpAndCreateVault } from "../helpers/api";

/**
 * Collects what a producer would put on a real queue, so each stage is driven
 * by the same message shape production would deliver.
 */
function recordingQueue<T>(): { sent: T[]; queue: Queue<T> } {
	const sent: T[] = [];
	return {
		sent,
		queue: {
			send: async (message: T) => {
				sent.push(message);
			},
		} as unknown as Queue<T>,
	};
}

function freeRetentionService(
	repository: DrizzleVaultStore,
	purgeQueue: CloudflareVaultPurgeQueue,
) {
	return new RunVaultRetentionService(
		repository,
		{ readOrganizationPolicy: async () => getSubscriptionPlanPolicy("free") },
		purgeQueue,
	);
}

async function backdateVault(vaultId: string, createdAt: number) {
	await env.DB.prepare("UPDATE vault SET created_at = ? WHERE id = ?")
		.bind(createdAt, vaultId)
		.run();
}

function queueMessage<T>(body: T) {
	return { body, ack: vi.fn(), retry: vi.fn() };
}

describe("vault inactivity retention integration", () => {
	it("deletes an inactive free vault and emails the owner afterwards", async () => {
		const fixture = await signUpAndCreateVault("Inactive free vault");
		const now = Date.now();
		await backdateVault(fixture.vaultId, now - FREE_VAULT_INACTIVITY_DELETE_AFTER_MS);

		const repository = new DrizzleVaultStore(createDb(env.DB));
		const purges = recordingQueue<VaultPurgeMessage>();
		await freeRetentionService(
			repository,
			new CloudflareVaultPurgeQueue(purges.queue),
		).run(now);

		expect(purges.sent).toEqual([
			{
				type: "vault_purge",
				reason: "inactivity",
				vaultId: fixture.vaultId,
				notice: {
					vaultName: "Inactive free vault",
					ownerEmail: fixture.email,
					lastCommitAt: null,
				},
			},
		]);

		// The vault is claimed before the purge runs, so it is already invisible
		// to the sync token path that gates new commits.
		const claimed = await env.DB.prepare(
			"SELECT deleted_at, purge_status FROM vault WHERE id = ?",
		)
			.bind(fixture.vaultId)
			.first<{ deleted_at: number; purge_status: string }>();
		expect(claimed?.purge_status).toBe("queued");
		expect(claimed?.deleted_at).toBeGreaterThan(0);

		const notices = recordingQueue<VaultRetentionEmailMessage>();
		const purgeConsumer = new VaultPurgeConsumer(
			new VaultPurgeService(repository, {
				purgeVault: vi.fn(async () => {}),
			}),
			new CloudflareVaultRetentionEmailQueue(notices.queue),
		);
		const purgeMessage = queueMessage(purges.sent[0]);
		await purgeConsumer.handleMessage(purgeMessage as never);

		expect(purgeMessage.ack).toHaveBeenCalledOnce();
		const purged = await env.DB.prepare("SELECT id FROM vault WHERE id = ?")
			.bind(fixture.vaultId)
			.first();
		expect(purged).toBeNull();

		const email = {
			send: vi.fn(async (_message: { to: string }) => ({
				messageId: "provider-1",
			})),
		};
		const noticeMessage = queueMessage(notices.sent[0]);
		await new VaultRetentionEmailConsumer(
			new EmailRetentionNotificationSender(
				email as never,
				"Synch <noreply@synch.run>",
			),
		).handleMessage(noticeMessage as never);

		expect(email.send).toHaveBeenCalledWith(
			expect.objectContaining({ to: fixture.email }),
		);
		expect(noticeMessage.ack).toHaveBeenCalledOnce();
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

		const repository = new DrizzleVaultStore(createDb(env.DB));
		const purges = recordingQueue<VaultPurgeMessage>();
		await freeRetentionService(
			repository,
			new CloudflareVaultPurgeQueue(purges.queue),
		).run(now);

		expect(purges.sent).toEqual([]);
		const kept = await env.DB.prepare("SELECT deleted_at FROM vault WHERE id = ?")
			.bind(fixture.vaultId)
			.first<{ deleted_at: number | null }>();
		expect(kept?.deleted_at).toBeNull();
	});
});
