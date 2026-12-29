import { Hono, type MiddlewareHandler } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";

import type { StorageStatusSnapshot } from "../../engine";
import type { SessionReader } from "../auth";
import { createEnsureAuthenticatedSession } from "../../platform/http/authenticated-session";
import { vaultParams } from "../../platform/http/vault-params";
import type { VaultKeyWrapperRecord, VaultRecord } from "./types";
import type { VaultService } from "./service";
import { vaultKeyEnvelopeSchema } from "./keys/envelope";

export function registerVaultRoutes(
	app: Hono,
	deps: {
		vaultService: VaultService;
		readStorageStatus: (vaultId: string) => Promise<StorageStatusSnapshot>;
		sessionReader: SessionReader;
		requireTrustedWriteOrigin: MiddlewareHandler;
	},
): void {
	const ensureAuthenticatedSession = createEnsureAuthenticatedSession(deps.sessionReader);

	// The list uses delayed summaries. Paused clients need live usage after a purge.
	app.get("/v1/vaults/:vaultId/storage", ensureAuthenticatedSession, vaultParams, async (c) => {
		const { vaultId } = c.req.valid("param");
		const vault = await deps.vaultService.getAccessibleVault(c.var.user.id, vaultId);
		if (!vault) return c.json({ error: "vault_access_denied" }, 403);
		c.header("Cache-Control", "no-store");
		return c.json(await deps.readStorageStatus(vault.id));
	});

	app.get("/v1/vaults", ensureAuthenticatedSession, async (c) => {
		const user = c.var.user;
		const includeDeleting = c.req.query("includeDeleting") === "true";
		const vaults = await deps.vaultService.listVaults(user.id, {
			includeDeleting,
			organizationId: c.req.query("organizationId"),
		});

		return c.json({
			vaults: vaults.map((vault) => ({
				...vaultSummary(vault),
				canChangePassword: vault.canChangePassword,
				deletedAt: vault.deletedAt?.toISOString() ?? null,
				deletionStatus: vault.purgeStatus,
				deletionError: vault.purgeError,
				storageUsedBytes: vault.storageUsedBytes ?? 0,
				storageLimitBytes: vault.storageLimitBytes ?? 0,
			})),
		});
	});

	app.post(
		"/v1/vaults",
		deps.requireTrustedWriteOrigin,
		ensureAuthenticatedSession,
		zValidator(
			"json",
			z.object({
				organizationId: z.string().min(1).optional(),
				name: z.string().trim().min(1),
				initialWrapper: z.object({
					kind: z.literal("password"),
					envelope: vaultKeyEnvelopeSchema,
				}),
			}),
		),
		async (c) => {
			const user = c.var.user;
			const body = c.req.valid("json");
			const created = await deps.vaultService.createVault(user.id, body.name, body.initialWrapper, body.organizationId);

			return c.json({ vault: vaultSummary(created) }, 201);
		},
	);

	app.get(
		"/v1/vaults/:vaultId/bootstrap",
		ensureAuthenticatedSession,
		vaultParams,
		async (c) => {
			const user = c.var.user;
			const { vaultId } = c.req.valid("param");
			const bootstrap = await deps.vaultService.getVaultBootstrap(user.id, vaultId);

			return c.json({
				vault: vaultSummary(bootstrap.vault),
				wrappers: bootstrap.wrappers.map(publicWrapper),
			});
		},
	);

	app.delete(
		"/v1/vaults/:vaultId",
		deps.requireTrustedWriteOrigin,
		ensureAuthenticatedSession,
		vaultParams,
		async (c) => {
			const user = c.var.user;
			const { vaultId } = c.req.valid("param");
			const result = await deps.vaultService.deleteVault(user.id, vaultId);

			return c.json({ vault: { id: result.vaultId, deletionStatus: result.deletionStatus } }, result.deletionStatus === "deleted" ? 200 : 202);
		},
	);

	app.put(
		"/v1/vaults/:vaultId/password-wrapper",
		deps.requireTrustedWriteOrigin,
		ensureAuthenticatedSession,
		vaultParams,
		zValidator(
			"json",
			z.object({
				envelope: vaultKeyEnvelopeSchema,
			}),
		),
		async (c) => {
			const user = c.var.user;
			const { vaultId } = c.req.valid("param");
			const body = c.req.valid("json");
			const wrapper = await deps.vaultService.replacePasswordWrapper(
				user.id,
				vaultId,
				body.envelope,
			);

			return c.json({
				wrapper: publicWrapper(wrapper),
			});
		},
	);
}

function vaultSummary({ id, organizationId, name, activeKeyVersion, createdAt }: VaultRecord) {
	return { id, organizationId, name, activeKeyVersion, createdAt: createdAt.toISOString() };
}

function publicWrapper(wrapper: VaultKeyWrapperRecord) {
	const { id, vaultId, keyVersion, kind, userId, envelope, createdAt, revokedAt } = wrapper;
	return {
		id, vaultId, keyVersion, kind, userId, envelope,
		createdAt: createdAt.toISOString(),
		revokedAt: revokedAt?.toISOString() ?? null,
	};
}
