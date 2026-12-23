import { describe, expect, it, vi } from "bun:test";
import { ApiRequestError, type HttpResponseLike } from "@synch/sync-transport/http";
import { OrganizationApiUnavailableError, SharingClient, type SharingOrganization } from "./client";

function setup(responses: HttpResponseLike[]) {
  const request = vi.fn(async () => responses.shift()!);
  return { request, client: new SharingClient({ request }, "https://server.example", "token") };
}

describe("organization API discovery", () => {
  it("identifies the missing collection endpoint on older servers", async () => {
    const { client, request } = setup([{ status: 404, text: "404 Not Found" }]);
    await expect(client.organizations()).rejects.toBeInstanceOf(OrganizationApiUnavailableError);
    expect(request).toHaveBeenCalledOnce();
  });

  it("does not mistake a removed organization for an unsupported server", async () => {
    const { client } = setup([
      { status: 200, json: { organizations: [{ id: "gone" }] } },
      { status: 404, json: { error: "not_found" } },
    ]);
    await expect(client.organizations()).rejects.toBeInstanceOf(ApiRequestError);
  });

  it.each([401, 403, 500, 503])("preserves collection errors (%s)", async (status) => {
    const { client } = setup([{ status, json: { error: "failed" } }]);
    await expect(client.organizations()).rejects.toMatchObject({ name: "ApiRequestError", status });
  });

  it("preserves network failures", async () => {
    const client = new SharingClient(
      {
        request: async () => {
          throw new Error("offline");
        },
      },
      "https://server.example",
      "token",
    );
    await expect(client.organizations()).rejects.toThrow("offline");
  });
});

it("encodes vault and request IDs as separate path segments", async () => {
  const { client, request } = setup([
    { status: 200, json: { requests: [] } },
    { status: 200, json: {} },
  ]);
  await client.requests("a/b");
  await client.getRequest("a/b", "c?#");
  const url = "https://server.example/v1/vaults/a%2Fb/key-requests";
  expect(request).toHaveBeenNthCalledWith(1, expect.objectContaining({ url }));
  expect(request).toHaveBeenNthCalledWith(2, expect.objectContaining({ url: url + "/c%3F%23" }));
});

describe("organization sharing details and collaborator mutations", () => {
  it("reads billingUrl, members, and invitations from organization details", async () => {
    const detail: SharingOrganization = {
      id: "org-1",
      name: "Acme Workspace",
      role: "owner",
      billingUrl: "https://synch.run/billing?organizationId=org-1",
      sharing: { enabled: true, memberLimit: 3 },
      members: [
        { id: "u1", name: "Alex", email: "alex@acme.io", role: "owner" },
        { id: "u2", name: "Sam", email: "sam@acme.io", role: "member" },
      ],
      invitations: [
        {
          id: "inv-1",
          organizationId: "org-1",
          email: "jordan@acme.io",
          role: "member",
          status: "pending",
          expiresAt: "2026-12-22T00:00:00.000Z",
          createdAt: "2026-12-20T00:00:00.000Z",
          inviterId: "u1",
        },
      ],
      vaults: [],
    };
    const { client } = setup([
      {
        status: 200,
        json: { organizations: [{ id: "org-1", name: "Acme Workspace", role: "owner" }] },
      },
      { status: 200, json: detail },
    ]);

    const organizations = await client.organizations();
    expect(organizations).toEqual([detail]);
  });

  it("invites, resends, cancels invitations, and removes members with encoded IDs", async () => {
    const { client, request } = setup([
      {
        status: 201,
        json: {
          id: "inv-1",
          url: "https://server.example/invitations?invitationId=inv-1",
          emailSent: false,
        },
      },
      {
        status: 200,
        json: {
          id: "inv-1",
          url: "https://server.example/invitations?invitationId=inv-1",
          emailSent: true,
        },
      },
      { status: 200, json: { ok: true } },
      { status: 200, json: { pending: false } },
    ]);

    const invited = await client.inviteMember("org/1", "jordan@acme.io", "admin");
    expect(invited).toEqual({
      id: "inv-1",
      url: "https://server.example/invitations?invitationId=inv-1",
      emailSent: false,
    });
    expect(request).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        url: "https://server.example/v1/organizations/org%2F1/invitations",
        method: "POST",
        body: JSON.stringify({ email: "jordan@acme.io", role: "admin" }),
      }),
    );

    const resent = await client.resendInvitation("org/1", "inv/1");
    expect(resent.emailSent).toBe(true);
    expect(request).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        url: "https://server.example/v1/organizations/org%2F1/invitations/inv%2F1/resend",
        method: "POST",
      }),
    );

    await client.cancelInvitation("org/1", "inv/1");
    expect(request).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        url: "https://server.example/v1/organizations/org%2F1/invitations/inv%2F1/cancel",
        method: "POST",
      }),
    );

    const removed = await client.removeMember("org/1", "user/2");
    expect(removed).toEqual({ pending: false });
    expect(request).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        url: "https://server.example/v1/organizations/org%2F1/members/user%2F2",
        method: "DELETE",
      }),
    );
  });

  it("surfaces server member limit errors on inviteMember", async () => {
    const { client } = setup([
      {
        status: 409,
        json: {
          error: "invitation_conflict",
          message: "Member limit reached, or this person is already a member or invited",
        },
      },
    ]);

    await expect(client.inviteMember("org-1", "extra@acme.io", "member")).rejects.toMatchObject({
      name: "ApiRequestError",
      status: 409,
      message: "Member limit reached, or this person is already a member or invited",
    });
  });
});
