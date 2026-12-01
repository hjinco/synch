import { Hono, type MiddlewareHandler } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import type { SessionReader } from "../../auth/session";
import { createEnsureAuthenticatedSession } from "../../platform/http/authenticated-session";
import { vaultKeyEnvelopeSchema } from "../../vault/application/dto/vault-key-envelope";
import type { SharingService } from "../application";
import { SharingError } from "../application/types";

const id = z.uuid();
const role = z.enum(["admin", "member"]);
const envelope = z
	.object({
		version: z.literal(1),
		algorithm: z.literal("rsa-oaep-sha256"),
		ciphertext: z.string().regex(/^[A-Za-z0-9+/]{512}$/),
	})
	.strict();

export function registerSharingRoutes(
	app: Hono,
	deps: {
		sharing: SharingService;
		sessionReader: SessionReader;
		requireTrustedWriteOrigin: MiddlewareHandler;
	},
) {
	const signedIn = createEnsureAuthenticatedSession(deps.sessionReader);
	const write = [signedIn, deps.requireTrustedWriteOrigin] as const;
	const api = new Hono();
	const service = deps.sharing;
	api.get("/organizations", signedIn, async (c) =>
		c.json({ organizations: await service.listOrganizations(c.var.user.id) }),
	);
	api.get("/organizations/:orgId", signedIn, async (c) =>
		c.json(await service.organization(c.var.user.id, c.req.param("orgId"))),
	);
	api.patch(
		"/organizations/:orgId",
		...write,
		zValidator(
			"json",
			z.object({ name: z.string().trim().min(1).max(100) }).strict(),
		),
		async (c) => {
			await service.rename(
				c.var.user.id,
				c.req.param("orgId"),
				c.req.valid("json").name,
			);
			return c.json({ ok: true });
		},
	);
	api.get("/organizations/:orgId/members", signedIn, async (c) =>
		c.json({
			members: (await service.organization(c.var.user.id, c.req.param("orgId")))
				.members,
		}),
	);
	api.post(
		"/organizations/:orgId/invitations",
		...write,
		zValidator(
			"json",
			z
				.object({
					email: z.email(),
					role: role.default("member"),
					vaults: z
						.array(z.object({ vaultId: id }).strict())
						.max(0, "All organization vaults are included; remove the vault selection").optional(),
				})
				.strict(),
		),
		async (c) =>
			c.json(
				await service.invite(
					c.var.user,
					c.req.param("orgId"),
					c.req.valid("json"),
				),
				201,
			),
	);
	api.get("/organizations/:orgId/invitations", signedIn, async (c) =>
		c.json({
			invitations: (
				await service.organization(c.var.user.id, c.req.param("orgId"))
			).invitations,
		}),
	);
	api.post("/organizations/:orgId/invitations/:id/resend", ...write, async (c) =>
		c.json(
			await service.resend(
				c.var.user.id,
				c.req.param("orgId"),
				c.req.param("id"),
			),
		),
	);
	api.post("/organizations/:orgId/invitations/:id/cancel", ...write, async (c) => {
		await service.cancel(
			c.var.user.id,
			c.req.param("orgId"),
			c.req.param("id"),
		);
		return c.json({ ok: true });
	});
	api.get("/invitations/:id", signedIn, async (c) =>
		c.json(await service.invitation(c.var.user, c.req.param("id"))),
	);
	api.post("/invitations/:id/accept", ...write, async (c) =>
		c.json(await service.respond(c.var.user, c.req.param("id"), true)),
	);
	api.post("/invitations/:id/reject", ...write, async (c) =>
		c.json(await service.respond(c.var.user, c.req.param("id"), false)),
	);
	api.patch(
		"/organizations/:orgId/members/:userId",
		...write,
		zValidator("json", z.object({ role }).strict()),
		async (c) =>
			c.json(
				await service.changeMember(
					c.var.user.id,
					c.req.param("orgId"),
					c.req.param("userId"),
					c.req.valid("json").role,
				),
			),
	);
	api.delete("/organizations/:orgId/members/:userId", ...write, async (c) =>
		c.json(
			await service.changeMember(
				c.var.user.id,
				c.req.param("orgId"),
				c.req.param("userId"),
			),
		),
	);
	// Keep old clients from treating removed per-vault controls as successful writes.
	for (const path of ["/vaults/:vaultId/members", "/vaults/:vaultId/grants"]) {
		api.post(path, ...write, (c) => c.json({
			error: "organization_access_inherited",
			message: "All organization members have vault access. Manage organization membership instead.",
		}, 410));
	}
	api.delete("/vaults/:vaultId/members/:userId", ...write, (c) => c.json({
		error: "organization_access_inherited",
		message: "Vault access is inherited. Remove the member from the organization to revoke access.",
	}, 410));
	api.get("/vaults/:vaultId/key-requests", signedIn, async (c) =>
		c.json({
			requests: await service.listKeyRequests(
				c.var.user.id,
				c.req.param("vaultId"),
			),
		}),
	);
	api.get("/vaults/:vaultId/key-requests/:id", signedIn, async (c) =>
		c.json(
			await service.getKeyRequest(
				c.var.user.id,
				c.req.param("vaultId"),
				c.req.param("id"),
			),
		),
	);
	api.post(
		"/vaults/:vaultId/key-requests",
		...write,
		zValidator(
			"json",
			z
				.object({
					id,
					publicKey: z
						.string()
						.min(400)
						.max(1024)
						.regex(/^[A-Za-z0-9+/]+={0,2}$/),
				})
				.strict(),
		),
		async (c) => {
			const input = c.req.valid("json");
			try {
				const key = await crypto.subtle.importKey(
					"spki",
					Uint8Array.from(atob(input.publicKey), (v) => v.charCodeAt(0)),
					{ name: "RSA-OAEP", hash: "SHA-256" },
					false,
					["encrypt"],
				);
				const params = key.algorithm as unknown as {
					modulusLength: number;
					publicExponent: Uint8Array;
				};
				if (
					params.modulusLength !== 3072 ||
					Array.from(params.publicExponent).join(",") !== "1,0,1"
				)
					throw new Error("Invalid key");
			} catch {
				throw new SharingError(
					400,
					"invalid_receiver_key",
					"Invalid receiver key",
				);
			}
			return c.json(
				await service.startKeyRequest(
					c.var.user.id,
					c.req.param("vaultId"),
					input.id,
					input.publicKey,
				),
				201,
			);
		},
	);
	api.post(
		"/vaults/:vaultId/key-requests/:id/approve",
		...write,
		zValidator("json", z.object({ envelope }).strict()),
		async (c) => {
			await service.approveKeyRequest(
				c.var.user.id,
				c.req.param("vaultId"),
				c.req.param("id"),
				c.req.valid("json").envelope,
			);
			return c.json({ ok: true });
		},
	);
	api.post(
		"/vaults/:vaultId/key-requests/:id/complete",
		...write,
		zValidator("json", z.object({ envelope: vaultKeyEnvelopeSchema }).strict()),
		async (c) => {
			await service.completeKeyRequest(
				c.var.user.id,
				c.req.param("vaultId"),
				c.req.param("id"),
				c.req.valid("json").envelope,
			);
			return c.json({ ok: true });
		},
	);
	app.route("/v1", api);
}
