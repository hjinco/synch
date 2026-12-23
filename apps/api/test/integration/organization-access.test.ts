import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_VAULT_WRAPPER,
  jsonRequest,
  signUpAccount,
  signUpAndCreateVault,
} from "../helpers/api";
import { mutation, plus, startTransfer } from "../helpers/cloudflare-sharing";

async function createPlusOrganization() {
  const owner = await signUpAndCreateVault();
  await plus(owner.organizationId);
  return owner;
}

type Owner = Awaited<ReturnType<typeof createPlusOrganization>>;

async function invite(owner: Owner, role: "member" | "admin" = "member") {
  const recipient = await signUpAccount();
  await env.DB.prepare("UPDATE user SET email_verified=1 WHERE id=?").bind(recipient.userId).run();
  const path = `/v1/organizations/${owner.organizationId}/invitations`;
  const result = await jsonRequest<{ id: string }>(
    path,
    mutation(owner.sessionCookie, {
      email: recipient.email,
      role,
    }),
  );
  expect(result.response.status).toBe(201);
  const id = result.json!.id;
  const invitation = "/v1/invitations/" + id;
  const respond = (action: "accept" | "reject") =>
    jsonRequest(invitation + "/" + action, mutation(recipient.sessionCookie));
  const manage = (action: "cancel" | "resend") =>
    jsonRequest(`${path}/${id}/${action}`, mutation(owner.sessionCookie));
  return { id, invitation, recipient, respond, manage };
}

function read(path: string, cookie: string) {
  return jsonRequest(path, { headers: { cookie } });
}

describe("organization invitations", () => {
  it.each(["canceled", "rejected", "expired"])(
    "keeps a %s invitation closed without granting membership",
    async (status) => {
      const owner = await createPlusOrganization();
      const { id, invitation, recipient, respond, manage } = await invite(owner);
      if (status === "expired") {
        await env.DB.prepare("UPDATE invitation SET expires_at=0 WHERE id=?").bind(id).run();
      } else {
        const result = status === "canceled" ? await manage("cancel") : await respond("reject");
        expect(result.response.status).toBe(200);
      }

      for (const result of [await respond("accept"), await manage("resend")]) {
        expect(result.response.status).toBe(409);
        expect(result.json).toMatchObject({ error: "invitation_unavailable" });
      }
      expect((await read(invitation, recipient.sessionCookie)).json).toMatchObject({ id, status });
      const membership = await env.DB.prepare(
        "SELECT id FROM member WHERE organization_id=? AND user_id=?",
      )
        .bind(owner.organizationId, recipient.userId)
        .first();
      expect(membership).toBeNull();
    },
  );

  it("resends the same pending invitation after the delivery cooldown", async () => {
    const owner = await createPlusOrganization();
    const { id, invitation, recipient, respond, manage } = await invite(owner);
    const limited = await manage("resend");
    expect(limited.response.status).toBe(429);
    expect(limited.json).toMatchObject({ error: "delivery_rate_limited" });
    await env.DB.prepare(
      "UPDATE sharing_audit SET created_at=? WHERE target_id=? AND action='invitation_delivery'",
    )
      .bind(Date.now() - 60_000, id)
      .run();
    const resent = await manage("resend");
    expect(resent.response.status).toBe(200);
    expect(resent.json).toMatchObject({ id });
    expect((await read(invitation, recipient.sessionCookie)).json).toMatchObject({
      status: "pending",
    });
    expect((await respond("accept")).response.status).toBe(200);
    expect((await read(invitation, recipient.sessionCookie)).json).toMatchObject({
      status: "accepted",
    });
  });
});

describe("organization billing", () => {
  it("checks the selected organization for status and each billing operation", async () => {
    const owner = await createPlusOrganization();
    const { recipient, respond } = await invite(owner);
    const organizationId = owner.organizationId;
    const path = "/v1/billing/status?organizationId=" + organizationId;
    const status = () => read(path, recipient.sessionCookie);
    const expectWriteDenied = async () => {
      for (const action of ["checkout", "change", "portal"]) {
        const body =
          action === "portal"
            ? { organizationId }
            : { organizationId, planId: "plus", billingInterval: "monthly" };
        const result = await jsonRequest(
          "/v1/billing/" + action,
          mutation(recipient.sessionCookie, body),
        );
        expect(result.response.status, action).toBe(403);
        expect(result.json).toMatchObject({ error: "billing_permission_required" });
      }
    };

    const denied = await status();
    expect(denied.response.status).toBe(403);
    expect(denied.json).toMatchObject({ error: "billing_permission_required" });
    await expectWriteDenied();
    expect((await respond("accept")).response.status).toBe(200);
    expect((await status()).json).toMatchObject({ canManageBilling: false, planId: "plus" });
    await expectWriteDenied();
    const memberPath = `/v1/organizations/${organizationId}/members/${recipient.userId}`;
    const promotion = await jsonRequest(
      memberPath,
      mutation(owner.sessionCookie, { role: "admin" }, "PATCH"),
    );
    expect(promotion.response.status).toBe(200);
    for (const cookie of [owner.sessionCookie, recipient.sessionCookie]) {
      expect((await read(path, cookie)).json).toMatchObject({
        canManageBilling: true,
        planId: "plus",
      });
    }
  });
});

async function requestKey(owner: Owner, role: "member" | "admin") {
  const { recipient, respond } = await invite(owner, role);
  expect((await respond("accept")).response.status).toBe(200);
  const id = crypto.randomUUID();
  const path = `/v1/vaults/${owner.vaultId}/key-requests`;
  const { envelope } = await startTransfer(path, recipient.sessionCookie, id);
  const request = path + "/" + id;
  const wrapper = {
    ...DEFAULT_VAULT_WRAPPER.envelope,
    version: 2,
    binding: { vaultId: owner.vaultId, userId: recipient.userId },
  };
  return {
    id,
    path,
    recipient,
    state: () => read(request, recipient.sessionCookie),
    approve: (cookie: string) => jsonRequest(request + "/approve", mutation(cookie, { envelope })),
    complete: (cookie: string, binding = wrapper.binding) =>
      jsonRequest(request + "/complete", mutation(cookie, { envelope: { ...wrapper, binding } })),
  };
}

describe("vault key enrollment", () => {
  it("requires an enrolled manager to approve and the requester to complete", async () => {
    const owner = await createPlusOrganization();
    const admin = await requestKey(owner, "admin");
    const member = await requestKey(owner, "member");
    const manager = admin.recipient.sessionCookie;
    const requester = member.recipient.sessionCookie;

    // Organization management and possession of the vault key are separate.
    expect((await member.approve(manager)).response.status).toBe(403);
    expect((await member.state()).json).toMatchObject({ status: "pending", envelopeJson: null });
    expect((await admin.approve(owner.sessionCookie)).response.status).toBe(200);
    expect((await admin.complete(manager)).response.status).toBe(200);
    expect((await member.approve(manager)).response.status).toBe(200);
    expect((await member.complete(manager)).response.status).toBe(403);
    const mismatch = await member.complete(requester, {
      vaultId: owner.vaultId,
      userId: owner.userId,
    });
    expect(mismatch.response.status).toBe(400);
    expect(mismatch.json).toMatchObject({ error: "invalid_wrapper" });
    expect((await member.state()).json).toMatchObject({
      status: "approved",
      approvedBy: admin.recipient.userId,
      envelopeJson: expect.any(String),
    });

    expect((await member.complete(requester)).response.status).toBe(200);
    expect((await member.state()).json).toMatchObject({ status: "completed", envelopeJson: null });
    expect((await read(member.path, manager)).json).toEqual({ requests: [] });
  });

  it("limits pending members to their own requests in both detail and list responses", async () => {
    const owner = await createPlusOrganization();
    const first = await requestKey(owner, "member");
    const second = await requestKey(owner, "member");
    const cookie = first.recipient.sessionCookie;
    expect((await read(second.path + "/" + second.id, cookie)).response.status).toBe(403);
    expect((await read(first.path, cookie)).json).toEqual({
      requests: [expect.objectContaining({ id: first.id })],
    });
    expect((await read(first.path, owner.sessionCookie)).json).toMatchObject({
      requests: expect.arrayContaining(
        [first.id, second.id].map((id) => expect.objectContaining({ id })),
      ),
    });
  });
});
