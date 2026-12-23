import { testId } from "../helpers/uuid";
import { clientOperation, mutation, plus, startTransfer } from "../helpers/cloudflare-sharing";
import {
  SYNC_WEBSOCKET_PROTOCOL,
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
} from "../../src/server/modules/sync";
import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { createDb } from "../../src/deploy/runtimes/cloudflare/app-db";
import {
  invitation,
  member,
  sharingRefresh,
  vault,
  vaultKeyRequest,
  vaultMembership,
} from "../../src/server/db/d1";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { createQueueConsumer } from "../../src/deploy/targets/cloudflare-managed/queue";
import {
  apiRequest,
  jsonRequest,
  signUpAccount,
  signUpAndCreateVault,
  DEFAULT_VAULT_WRAPPER,
  issueSyncToken,
} from "../helpers/api";
import { object, plan, transferClient } from "../helpers/v3-client";

describe("Plus organization sharing on Cloudflare", () => {
  it("lists visible members and invitations without draining pending sharing refreshes", async () => {
    const owner = await signUpAndCreateVault();
    const account = await signUpAccount({ name: "Organization member" });
    const path = `/v1/organizations/${owner.organizationId}`;
    const list = (name: "members" | "invitations", cookie: string) =>
      jsonRequest(`${path}/${name}`, { headers: { cookie } });
    for (const name of ["members", "invitations"] as const) {
      expect((await list(name, account.sessionCookie)).response.status).toBe(403);
    }

    const db = createDb(env.DB);
    const createdAt = new Date();
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: owner.organizationId,
      userId: account.userId,
      role: "member",
      createdAt,
    });
    const expired = {
      id: crypto.randomUUID(),
      organizationId: owner.organizationId,
      email: "expired@example.com",
      inviterId: owner.userId,
      role: "member",
      status: "pending",
      createdAt,
      expiresAt: new Date(0),
    };
    await db.insert(invitation).values(expired);
    const task = { vaultId: owner.vaultId, revision: crypto.randomUUID(), createdAt: Date.now() };
    await db.insert(sharingRefresh).values(task);

    expect((await list("members", account.sessionCookie)).json).toEqual({
      members: [
        { id: account.userId, name: "Organization member", email: account.email, role: "member" },
      ],
    });
    expect((await list("invitations", account.sessionCookie)).json).toEqual({ invitations: [] });
    const members = await list("members", owner.sessionCookie);
    expect(members.json).toEqual({
      members: expect.arrayContaining([
        expect.objectContaining({ id: owner.userId, role: "owner" }),
        expect.objectContaining({ id: account.userId, role: "member" }),
      ]),
    });
    expect((await list("invitations", owner.sessionCookie)).json).toEqual({
      invitations: [
        {
          ...expired,
          createdAt: createdAt.toISOString(),
          expiresAt: expired.expiresAt.toISOString(),
        },
      ],
    });
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, owner.vaultId)),
    ).toEqual([task]);
  });

  it("loads organization details without draining sharing refreshes, pruning expired requests, or scaling queries with vault count", async () => {
    const owner = await signUpAndCreateVault();
    const otherOwner = await signUpAndCreateVault();
    const account = await signUpAccount({ name: "Standard member" });
    const path = `/v1/organizations/${owner.organizationId}`;

    expect(
      (await jsonRequest(path, { headers: { cookie: account.sessionCookie } })).response.status,
    ).toBe(403);

    const db = createDb(env.DB);
    const createdAt = new Date();
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: owner.organizationId,
      userId: account.userId,
      role: "member",
      createdAt,
    });
    const extraVaultId = crypto.randomUUID();
    await db.insert(vault).values({
      id: extraVaultId,
      organizationId: owner.organizationId,
      name: "Second vault",
      activeKeyVersion: 1,
    });
    await db.insert(vaultMembership).values([
      { vaultId: extraVaultId, userId: owner.userId, isCreator: true, status: "active" },
      {
        vaultId: owner.vaultId,
        userId: account.userId,
        isCreator: false,
        status: "revoked",
        revokedAt: createdAt,
      },
    ]);

    const tasks = [
      { vaultId: owner.vaultId, revision: crypto.randomUUID(), createdAt: Date.now() },
      { vaultId: otherOwner.vaultId, revision: crypto.randomUUID(), createdAt: Date.now() + 1 },
    ];
    await db.insert(sharingRefresh).values(tasks);

    const expiredRequestId = crypto.randomUUID();
    await db.insert(vaultKeyRequest).values({
      id: expiredRequestId,
      vaultId: owner.vaultId,
      userId: account.userId,
      purpose: "enrollment",
      accessVersion: 1,
      publicKey: "test-public-key",
      status: "pending",
      expiresAt: 1,
      createdAt: 0,
    });

    const prepareSpy = vi.spyOn(env.DB, "prepare");
    const ownerResponse = await jsonRequest<{
      role: string;
      vaults: {
        id: string;
        personal: boolean;
        status: string;
        members: { userId: string; status: string }[];
      }[];
    }>(path, { headers: { cookie: owner.sessionCookie } });
    const ownerQueriesWith2Vaults = prepareSpy.mock.calls.length;
    expect(ownerResponse.response.status).toBe(200);
    expect(ownerResponse.json!.role).toBe("owner");
    expect(ownerResponse.json!.vaults).toHaveLength(2);
    expect(ownerResponse.json!.vaults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: owner.vaultId,
          personal: true,
          status: "active",
          members: expect.arrayContaining([
            expect.objectContaining({ userId: owner.userId, status: "active" }),
            expect.objectContaining({ userId: account.userId, status: "pending_key" }),
          ]),
        }),
        expect.objectContaining({
          id: extraVaultId,
          personal: true,
          status: "active",
          members: expect.arrayContaining([
            expect.objectContaining({ userId: owner.userId, status: "active" }),
            expect.objectContaining({ userId: account.userId, status: "pending_key" }),
          ]),
        }),
      ]),
    );

    prepareSpy.mockClear();
    const memberResponse = await jsonRequest<{
      role: string;
      members: { id: string }[];
      invitations: unknown[];
      vaults: { id: string; personal: boolean; status: string; members: unknown[] }[];
    }>(path, { headers: { cookie: account.sessionCookie } });
    const memberQueriesWith2Vaults = prepareSpy.mock.calls.length;
    expect(memberResponse.response.status).toBe(200);
    expect(memberResponse.json!.role).toBe("member");
    expect(memberResponse.json!.members).toEqual([expect.objectContaining({ id: account.userId })]);
    expect(memberResponse.json!.invitations).toEqual([]);
    expect(memberResponse.json!.vaults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: owner.vaultId,
          personal: false,
          status: "pending_key",
          members: [],
        }),
        expect.objectContaining({
          id: extraVaultId,
          personal: false,
          status: "pending_key",
          members: [],
        }),
      ]),
    );

    // Adding more vaults must not increase D1 query count.
    for (let i = 0; i < 4; i++) {
      const vid = crypto.randomUUID();
      await db.insert(vault).values({
        id: vid,
        organizationId: owner.organizationId,
        name: `Extra vault ${i}`,
        activeKeyVersion: 1,
      });
      await db.insert(vaultMembership).values({
        vaultId: vid,
        userId: owner.userId,
        isCreator: true,
        status: "active",
      });
    }
    prepareSpy.mockClear();
    const ownerWith6Vaults = await jsonRequest<{ vaults: unknown[] }>(path, {
      headers: { cookie: owner.sessionCookie },
    });
    expect(ownerWith6Vaults.response.status).toBe(200);
    expect(ownerWith6Vaults.json!.vaults).toHaveLength(6);
    expect(prepareSpy.mock.calls.length).toBe(ownerQueriesWith2Vaults);

    prepareSpy.mockClear();
    const memberWith6Vaults = await jsonRequest<{ vaults: unknown[] }>(path, {
      headers: { cookie: account.sessionCookie },
    });
    expect(memberWith6Vaults.response.status).toBe(200);
    expect(memberWith6Vaults.json!.vaults).toHaveLength(6);
    expect(prepareSpy.mock.calls.length).toBe(memberQueriesWith2Vaults);
    prepareSpy.mockRestore();

    // Neither queued sharing_refresh rows nor expired key requests were touched by reads.
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, owner.vaultId)),
    ).toEqual([tasks[0]]);
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, otherOwner.vaultId)),
    ).toEqual([tasks[1]]);
    const [keyReq] = await db
      .select()
      .from(vaultKeyRequest)
      .where(eq(vaultKeyRequest.id, expiredRequestId));
    expect(keyReq?.status).toBe("pending");
  });

  it("scopes interactive sharing endpoints so another organization's pending refresh rows stay untouched", async () => {
    const orgA = await signUpAndCreateVault();
    const orgB = await signUpAndCreateVault();
    const memberA = await signUpAccount();
    await plus(orgA.organizationId);
    await env.DB.prepare("UPDATE user SET email_verified=1 WHERE id=?").bind(memberA.userId).run();

    const db = createDb(env.DB);
    const orgBTask = { vaultId: orgB.vaultId, revision: crypto.randomUUID(), createdAt: 1 };
    await db.insert(sharingRefresh).values(orgBTask);

    // GET /v1/organizations/:orgId does not flush refreshes
    expect(
      (
        await jsonRequest(`/v1/organizations/${orgA.organizationId}`, {
          headers: { cookie: orgA.sessionCookie },
        })
      ).response.status,
    ).toBe(200);
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, orgB.vaultId)),
    ).toEqual([orgBTask]);

    // POST /v1/invitations/:id/accept flushes only Org A
    const invite = await jsonRequest<{ id: string }>(
      `/v1/organizations/${orgA.organizationId}/invitations`,
      mutation(orgA.sessionCookie, {
        email: memberA.email,
        role: "admin",
      }),
    );
    expect(invite.response.status).toBe(201);
    expect(
      (
        await jsonRequest(
          `/v1/invitations/${invite.json!.id}/accept`,
          mutation(memberA.sessionCookie),
        )
      ).response.status,
    ).toBe(200);
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, orgB.vaultId)),
    ).toEqual([orgBTask]);

    // POST /v1/vaults/:vaultId/key-requests/:id/complete flushes only the completed vault
    const reqId = crypto.randomUUID();
    const path = `/v1/vaults/${orgA.vaultId}/key-requests`;
    const transfer = await startTransfer(path, memberA.sessionCookie, reqId);
    expect(
      (
        await jsonRequest(
          `${path}/${reqId}/approve`,
          mutation(orgA.sessionCookie, {
            envelope: transfer.envelope,
          }),
        )
      ).response.status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(
          `${path}/${reqId}/complete`,
          mutation(memberA.sessionCookie, {
            envelope: {
              ...DEFAULT_VAULT_WRAPPER.envelope,
              version: 2,
              binding: { vaultId: orgA.vaultId, userId: memberA.userId },
            },
          }),
        )
      ).response.status,
    ).toBe(200);
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, orgB.vaultId)),
    ).toEqual([orgBTask]);

    // PATCH /v1/organizations/:orgId/members/:userId performs zero flushes
    expect(
      (
        await jsonRequest(
          `/v1/organizations/${orgA.organizationId}/members/${memberA.userId}`,
          mutation(orgA.sessionCookie, { role: "member" }, "PATCH"),
        )
      ).response.status,
    ).toBe(200);
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, orgB.vaultId)),
    ).toEqual([orgBTask]);

    // DELETE /v1/organizations/:orgId/members/:userId flushes only Org A
    const removed = await jsonRequest<{ pending: boolean }>(
      `/v1/organizations/${orgA.organizationId}/members/${memberA.userId}`,
      mutation(orgA.sessionCookie, undefined, "DELETE"),
    );
    expect(removed.response.status).toBe(200);
    expect(removed.json).toEqual({ pending: false });
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, orgA.vaultId)),
    ).toEqual([]);
    expect(
      await db.select().from(sharingRefresh).where(eq(sharingRefresh.vaultId, orgB.vaultId)),
    ).toEqual([orgBTask]);
  });

  it("uses organization roles for all vault management and preserves content access on demotion", async () => {
    const owner = await signUpAndCreateVault();
    const admin = await signUpAccount();
    await plus(owner.organizationId);
    await env.DB.prepare("UPDATE user SET email_verified=1 WHERE id=?").bind(admin.userId).run();
    const invite = await jsonRequest<{ id: string }>(
      `/v1/organizations/${owner.organizationId}/invitations`,
      mutation(owner.sessionCookie, {
        email: admin.email,
        role: "admin",
      }),
    );
    expect(invite.response.status).toBe(201);
    expect(
      (
        await jsonRequest(
          `/v1/invitations/${invite.json!.id}/accept`,
          mutation(admin.sessionCookie),
        )
      ).response.status,
    ).toBe(200);
    const organization = await jsonRequest<{
      vaults: { id: string; canManage: boolean; status: string }[];
    }>(`/v1/organizations/${owner.organizationId}`, { headers: { cookie: admin.sessionCookie } });
    expect(organization.json!.vaults).toEqual([
      expect.objectContaining({ id: owner.vaultId, canManage: true, status: "pending_key" }),
    ]);
    const created = await jsonRequest<{ vault: { id: string } }>(
      "/v1/vaults",
      mutation(admin.sessionCookie, {
        name: "Created by admin",
        organizationId: owner.organizationId,
        initialWrapper: DEFAULT_VAULT_WRAPPER,
      }),
    );
    expect(created.response.status).toBe(201);
    // The owner can delete a vault created by someone else before receiving its key.
    expect(
      (
        await jsonRequest(
          `/v1/vaults/${created.json!.vault.id}`,
          mutation(owner.sessionCookie, undefined, "DELETE"),
        )
      ).response.status,
    ).toBe(200);
    const id = crypto.randomUUID();
    const path = `/v1/vaults/${owner.vaultId}/key-requests`;
    const transfer = await startTransfer(path, admin.sessionCookie, id);
    expect(
      (
        await jsonRequest(
          `${path}/${id}/approve`,
          mutation(owner.sessionCookie, {
            envelope: transfer.envelope,
          }),
        )
      ).response.status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(
          `${path}/${id}/complete`,
          mutation(admin.sessionCookie, {
            envelope: {
              ...DEFAULT_VAULT_WRAPPER.envelope,
              version: 2,
              binding: { vaultId: owner.vaultId, userId: admin.userId },
            },
          }),
        )
      ).response.status,
    ).toBe(200);
    const token = await issueSyncToken(admin.sessionCookie, owner.vaultId, testId("admin-device"));
    expect(
      (
        await jsonRequest(
          `/v1/organizations/${owner.organizationId}/members/${admin.userId}`,
          mutation(owner.sessionCookie, { role: "member" }, "PATCH"),
        )
      ).response.status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(`/v1/vaults/${owner.vaultId}/bootstrap`, {
          headers: { cookie: admin.sessionCookie },
        })
      ).response.status,
    ).toBe(200);
    expect((await transferClient(apiRequest, token.token).status(plan())).status).toBe(404);
    expect(
      (
        await jsonRequest(
          `/v1/vaults/${owner.vaultId}`,
          mutation(admin.sessionCookie, undefined, "DELETE"),
        )
      ).response.status,
    ).toBe(403);
  });

  it("revokes existing tokens and sockets, then allows sync after access is granted again", async () => {
    const owner = await signUpAndCreateVault();
    const member = await signUpAccount();
    await env.DB.prepare("UPDATE user SET email_verified=1 WHERE id=?").bind(member.userId).run();
    const invites = `/v1/organizations/${owner.organizationId}/invitations`;
    const input = {
      email: member.email,
      role: "member",
    };
    expect((await jsonRequest(invites, mutation(owner.sessionCookie, input))).response.status).toBe(
      403,
    );
    expect(
      (
        await apiRequest(
          "/v1/auth/organization/invite-member",
          mutation(owner.sessionCookie, {
            organizationId: owner.organizationId,
            email: member.email,
            role: "member",
          }),
        )
      ).status,
    ).toBe(403);
    await plus(owner.organizationId);
    // A stale invitation form must not silently broaden a selected-vault invite.
    expect(
      (
        await jsonRequest(
          invites,
          mutation(owner.sessionCookie, {
            ...input,
            vaults: [{ vaultId: owner.vaultId }],
          }),
        )
      ).response.status,
    ).toBe(400);
    expect(
      (
        await jsonRequest(
          invites,
          mutation(owner.sessionCookie, {
            ...input,
            vaults: [{ vaultId: owner.vaultId, role: "admin" }],
          }),
        )
      ).response.status,
    ).toBe(400);
    expect(
      (
        await apiRequest(invites, {
          ...mutation(owner.sessionCookie, input),
          headers: {
            ...mutation(owner.sessionCookie).headers,
            origin: "https://untrusted.example",
          },
        })
      ).status,
    ).toBe(403);
    const invited = await jsonRequest<{ id: string }>(
      invites,
      mutation(owner.sessionCookie, input),
    );
    expect(invited.response.status).toBe(201);
    const inviteId = invited.json!.id;
    expect(
      (await jsonRequest(`/v1/invitations/${inviteId}/accept`, mutation(owner.sessionCookie)))
        .response.status,
    ).toBe(403);
    expect(
      (await jsonRequest(`/v1/invitations/${inviteId}/accept`, mutation(member.sessionCookie)))
        .response.status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(`/v1/vaults/${owner.vaultId}/bootstrap`, {
          headers: { cookie: member.sessionCookie },
        })
      ).response.status,
    ).toBe(403);
    const requestId = crypto.randomUUID();
    const path = `/v1/vaults/${owner.vaultId}/key-requests`;
    expect(
      (
        await jsonRequest(
          path,
          mutation(member.sessionCookie, {
            id: requestId,
            publicKey: "A".repeat(564),
          }),
        )
      ).response.status,
    ).toBe(400);
    const transfer = await startTransfer(path, member.sessionCookie, requestId);
    expect(
      (
        await jsonRequest(
          `${path}/${requestId}/approve`,
          mutation(owner.sessionCookie, {
            envelope: { version: 1, algorithm: "rsa-oaep-sha256", ciphertext: "A".repeat(512) },
          }),
        )
      ).response.status,
    ).toBe(400);
    expect(
      (
        await jsonRequest(
          `${path}/${requestId}/approve`,
          mutation(member.sessionCookie, {
            envelope: transfer.envelope,
          }),
        )
      ).response.status,
    ).toBe(403);
    expect(
      (
        await jsonRequest(
          `${path}/${requestId}/approve`,
          mutation(owner.sessionCookie, {
            envelope: transfer.envelope,
          }),
        )
      ).response.status,
    ).toBe(200);
    const approved = await jsonRequest<{ envelopeJson: string }>(`${path}/${requestId}`, {
      headers: { cookie: member.sessionCookie },
    });
    expect(approved.response.status).toBe(200);
    expect(
      await clientOperation<string>({
        op: "open",
        envelope: JSON.parse(approved.json!.envelopeJson),
        privateKey: transfer.receiver.privateKey,
        context: transfer.context,
      }),
    ).toBe(transfer.key);
    const envelope = {
      ...DEFAULT_VAULT_WRAPPER.envelope,
      version: 2,
      binding: { vaultId: owner.vaultId, userId: member.userId },
    };
    expect(
      (
        await jsonRequest(
          `${path}/${requestId}/complete`,
          mutation(member.sessionCookie, { envelope }),
        )
      ).response.status,
    ).toBe(200);
    const bootstrap = await jsonRequest<{
      wrappers: { userId: string; envelope: unknown }[];
    }>(`/v1/vaults/${owner.vaultId}/bootstrap`, {
      headers: { cookie: member.sessionCookie },
    });
    expect(bootstrap.json?.wrappers).toHaveLength(1);
    expect(bootstrap.json!.wrappers[0].userId).toBe(member.userId);
    const issued = await issueSyncToken(
      member.sessionCookie,
      owner.vaultId,
      testId("member-device"),
    );
    const connected = await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${issued.token}`,
      },
    });
    expect(connected.status).toBe(101);
    const socket = connected.webSocket!;
    socket.accept();
    const ownerToken = await issueSyncToken(
      owner.sessionCookie,
      owner.vaultId,
      testId("owner-device"),
    );
    const ownerConnection = await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${ownerToken.token}`,
      },
    });
    expect(ownerConnection.status).toBe(101);
    const ownerSocket = ownerConnection.webSocket!;
    ownerSocket.accept();
    // Every member with active vault access can edit encrypted content.
    expect(
      (
        await transferClient(apiRequest, issued.token).begin(
          plan({ ...object("block", 32), blobId: testId("member-edit") }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(
          `/v1/vaults/${owner.vaultId}`,
          mutation(member.sessionCookie, undefined, "DELETE"),
        )
      ).response.status,
    ).toBe(403);
    for (const path of ["grants", "members"]) {
      expect(
        (
          await jsonRequest(
            `/v1/vaults/${owner.vaultId}/${path}`,
            mutation(owner.sessionCookie, { userId: member.userId }),
          )
        ).response.status,
      ).toBe(410);
    }
    expect(
      (
        await jsonRequest(
          `/v1/vaults/${owner.vaultId}/members/${member.userId}`,
          mutation(owner.sessionCookie, undefined, "DELETE"),
        )
      ).response.status,
    ).toBe(410);
    expect(
      (
        await jsonRequest(`/v1/vaults/${owner.vaultId}/bootstrap`, {
          headers: { cookie: member.sessionCookie },
        })
      ).response.status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(
          "/v1/vaults",
          mutation(member.sessionCookie, {
            name: "Member cannot create",
            organizationId: owner.organizationId,
            initialWrapper: DEFAULT_VAULT_WRAPPER,
          }),
        )
      ).response.status,
    ).toBe(403);
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    expect(
      (
        await jsonRequest(
          `/v1/organizations/${owner.organizationId}/members/${member.userId}`,
          mutation(owner.sessionCookie, undefined, "DELETE"),
        )
      ).response.status,
    ).toBe(200);
    expect(await closed).toBe(1012);
    const ownerReply = new Promise<unknown>((resolve) =>
      ownerSocket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), {
        once: true,
      }),
    );
    ownerSocket.send(JSON.stringify({ type: "heartbeat", requestId: "owner-still-connected" }));
    expect(await ownerReply).toMatchObject({
      type: "heartbeat_ack",
      requestId: "owner-still-connected",
    });
    ownerSocket.close();
    const revocations = await runInDurableObject(
      env.SYNC_COORDINATOR.getByName(owner.vaultId),
      async (_, state) =>
        state.storage.sql
          .exec("SELECT key, minimum_version FROM sync_access_revocations")
          .toArray(),
    );
    expect(revocations).toContainEqual({ key: `user:${member.userId}`, minimum_version: 2 });
    expect(
      (
        await apiRequest(`/v1/sync/transfers/${testId("old-transfer")}`, {
          headers: { authorization: `Bearer ${issued.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await jsonRequest(
          "/v1/sync/token",
          mutation(member.sessionCookie, {
            vaultId: owner.vaultId,
            localVaultId: testId("member-device"),
          }),
        )
      ).response.status,
    ).toBe(403);
    expect(
      (await jsonRequest(`/v1/invitations/${inviteId}/accept`, mutation(member.sessionCookie)))
        .response.status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(`/v1/vaults/${owner.vaultId}/bootstrap`, {
          headers: { cookie: member.sessionCookie },
        })
      ).response.status,
    ).toBe(403);

    // Rejoining requires a new invitation, fresh key approval and a fresh token.
    const reinvited = await jsonRequest<{ id: string }>(
      invites,
      mutation(owner.sessionCookie, input),
    );
    expect(reinvited.response.status).toBe(201);
    expect(
      (
        await jsonRequest(
          `/v1/invitations/${reinvited.json!.id}/accept`,
          mutation(member.sessionCookie),
        )
      ).response.status,
    ).toBe(200);
    const renewedRequestId = crypto.randomUUID();
    const renewedTransfer = await startTransfer(path, member.sessionCookie, renewedRequestId);
    expect(
      (
        await jsonRequest(
          `${path}/${renewedRequestId}/approve`,
          mutation(owner.sessionCookie, {
            envelope: renewedTransfer.envelope,
          }),
        )
      ).response.status,
    ).toBe(200);
    expect(
      (
        await jsonRequest(
          `${path}/${renewedRequestId}/complete`,
          mutation(member.sessionCookie, {
            envelope,
          }),
        )
      ).response.status,
    ).toBe(200);
    const membership = await env.DB.prepare(
      "SELECT access_version FROM vault_membership WHERE vault_id=? AND user_id=?",
    )
      .bind(owner.vaultId, member.userId)
      .first<{ access_version: number }>();
    expect(membership?.access_version).toBe(3);
    expect(
      (
        await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
          headers: {
            Upgrade: "websocket",
            "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${issued.token}`,
          },
        })
      ).status,
    ).toBe(403);
    const renewed = await issueSyncToken(
      member.sessionCookie,
      owner.vaultId,
      testId("member-device"),
    );
    const reconnected = await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${renewed.token}`,
      },
    });
    expect(reconnected.status).toBe(101);
    const renewedSocket = reconnected.webSocket!;
    renewedSocket.accept();
    try {
      const reply = new Promise<unknown>((resolve) =>
        renewedSocket.addEventListener(
          "message",
          (event) => resolve(JSON.parse(String(event.data))),
          { once: true },
        ),
      );
      renewedSocket.send(
        JSON.stringify({
          type: "hello",
          requestId: "renewed-hello",
          lastKnownCursor: 0,
          clientType: "cli",
          clientVersion: "0.1.0",
        }),
      );
      expect(await reply).toMatchObject({ type: "hello_ack", requestId: "renewed-hello" });
    } finally {
      renewedSocket.close();
    }
  });
  it("suspends shared sync on subscription notifications and preserves retention and membership", async () => {
    const owner = await signUpAndCreateVault();
    await plus(owner.organizationId);
    await env.DB.prepare("UPDATE vault SET shared_at=? WHERE id=?")
      .bind(Date.now(), owner.vaultId)
      .run();
    const issued = await issueSyncToken(owner.sessionCookie, owner.vaultId, testId("owner-device"));

    const connected = await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${issued.token}`,
      },
    });
    expect(connected.status).toBe(101);
    connected.webSocket!.accept();
    const pausedTransfer = plan({ ...object("block", 32), blobId: testId("paused-history") });
    expect((await transferClient(apiRequest, issued.token).begin(pausedTransfer)).status).toBe(200);
    const closed = new Promise<number>((resolve) =>
      connected.webSocket!.addEventListener("close", (event) => resolve(event.code)),
    );
    await env.DB.prepare("UPDATE polar_subscription SET period_end=? WHERE organization_id=?")
      .bind(Date.now() - 1, owner.organizationId)
      .run();
    // The DO does not poll D1 or track subscription dates. The webhook's queued
    // policy refresh closes the socket, including clients that are idle.
    const stillConnected = new Promise<unknown>((resolve) =>
      connected.webSocket!.addEventListener(
        "message",
        (event) => resolve(JSON.parse(String(event.data))),
        { once: true },
      ),
    );
    connected.webSocket!.send(JSON.stringify({ type: "heartbeat", requestId: "before-webhook" }));
    expect(await stillConnected).toMatchObject({
      type: "heartbeat_ack",
      requestId: "before-webhook",
    });
    await deliverPolicyRefresh(owner.organizationId);
    expect(await closed).toBe(1012);
    expect((await transferClient(apiRequest, issued.token).status(pausedTransfer)).status).toBe(
      403,
    );
    expect(
      (
        await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
          headers: {
            Upgrade: "websocket",
            "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${issued.token}`,
          },
        })
      ).status,
    ).toBe(403);
    const stub = env.SYNC_COORDINATOR.getByName(owner.vaultId);
    await runInDurableObject(stub, async (instance, state) => {
      const expiredAt = Date.now() - 1;
      state.storage.sql.exec(
        "UPDATE blobs SET delete_after=? WHERE blob_id=unhex(?, '-')",
        expiredAt,
        testId("paused-history"),
      );
      state.storage.sql.exec(
        `INSERT INTO entry_versions (
        version_id, entry_id, source_revision, op_type, blob_id, encrypted_metadata,
        reason, bucket_start_ms, captured_at, expires_at, created_by_user_id, created_by_local_vault_id
      ) VALUES (unhex(?, '-'), unhex(?, '-'), 1, 'upsert', unhex(?, '-'), 'ciphertext', 'auto', NULL, 1, ?, 'owner', unhex(?, '-'))`,
        testId("retained-version"),
        testId("old-entry"),
        testId("paused-history"),
        expiredAt,
        testId("device"),
      );
      await (instance as unknown as { runGc(): Promise<void> }).runGc();
      expect(
        state.storage.sql
          .exec(
            "SELECT version_id FROM entry_versions WHERE version_id=unhex(?, '-')",
            testId("retained-version"),
          )
          .toArray(),
      ).toHaveLength(1);
      expect(
        state.storage.sql
          .exec("SELECT blob_id FROM blobs WHERE blob_id=unhex(?, '-')", testId("paused-history"))
          .toArray(),
      ).toHaveLength(1);
    });
    const denied = await jsonRequest(
      "/v1/sync/token",
      mutation(owner.sessionCookie, {
        vaultId: owner.vaultId,
        localVaultId: testId("owner-device"),
      }),
    );
    expect(denied.response.status).toBe(403);
    expect(denied.text).toContain("sharing_suspended");
    const row = await runInDurableObject(
      stub,
      async (_, state) =>
        state.storage.sql
          .exec<{
            days: number;
            quota: number;
          }>(
            "SELECT version_history_retention_days AS days, storage_limit_bytes AS quota FROM coordinator_state",
          )
          .toArray()[0],
    );
    expect(row).toMatchObject({ days: 365, quota: 30_000_000 });
    expect(
      (
        await env.DB.prepare("SELECT status FROM vault_membership WHERE vault_id=?")
          .bind(owner.vaultId)
          .first<{ status: string }>()
      )?.status,
    ).toBe("active");
    await env.DB.prepare("UPDATE polar_subscription SET period_end=? WHERE organization_id=?")
      .bind(Date.now() + 86400000, owner.organizationId)
      .run();
    await deliverPolicyRefresh(owner.organizationId);
    expect(
      await runInDurableObject(
        stub,
        async (_, state) =>
          state.storage.sql.exec("SELECT storage_limit_bytes FROM coordinator_state").one()
            .storage_limit_bytes,
      ),
    ).toBe(5_000_000_000);
    const renewed = await issueSyncToken(
      owner.sessionCookie,
      owner.vaultId,
      testId("renewed-owner-device"),
    );
    const resumed = await apiRequest(`/v1/vaults/${owner.vaultId}/socket`, {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${renewed.token}`,
      },
    });
    expect(resumed.status).toBe(101);
    resumed.webSocket!.accept();
    resumed.webSocket!.close();
    expect(
      (
        await jsonRequest(
          "/v1/sync/token",
          mutation(owner.sessionCookie, {
            vaultId: owner.vaultId,
            localVaultId: testId("owner-device"),
          }),
        )
      ).response.status,
    ).toBe(200);
  });
});

async function deliverPolicyRefresh(organizationId: string): Promise<void> {
  const message = {
    body: { type: "subscription_policy_refresh", organizationId },
    ack: vi.fn(),
    retry: vi.fn(),
  };
  await createQueueConsumer(env).handleBatch({ messages: [message] } as never);
  expect(message.ack).toHaveBeenCalledOnce();
  expect(message.retry).not.toHaveBeenCalled();
}
