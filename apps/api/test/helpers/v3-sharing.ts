import { expect } from "vitest";
import { DEFAULT_VAULT_WRAPPER } from "./api-client";
import type { runVaultClient } from "./vault-client.mjs";
import { id, type ApiRequest } from "./v3-client";

export async function shareVault(
  request: ApiRequest,
  owner: { sessionCookie: string; vaultId: string; organizationId: string },
  member: { sessionCookie: string; email: string; userId: string },
  client: typeof runVaultClient,
) {
  const { vaultId, organizationId } = owner;
  const { userId, email } = member;
  async function send(
    as: { sessionCookie: string },
    path: string,
    status: number,
    body?: unknown,
    method = "POST",
  ) {
    const response = await request(path, {
      method,
      headers: { cookie: as.sessionCookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status, path).toBe(status);
    return response.json();
  }

  const organization = "/v1/organizations/" + organizationId;
  const invitation = (await send(owner, organization + "/invitations", 201, {
    email,
    role: "member",
  })) as { id: string };
  await send(member, "/v1/invitations/" + invitation.id + "/accept", 200);

  const path = "/v1/vaults/" + vaultId + "/key-requests";
  const requestId = id();
  const receiver = await client({ op: "receiver" });
  if (typeof receiver === "string" || !("publicKey" in receiver))
    throw new Error("Missing receiver");
  const { publicKey } = receiver;
  const { accessVersion } = (await send(member, path, 201, { id: requestId, publicKey })) as {
    accessVersion: number;
  };
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
  const envelope = await client({
    op: "seal",
    key,
    publicKey,
    context: { requestId, vaultId, userId, accessVersion },
  });
  await send(owner, path + "/" + requestId + "/approve", 200, { envelope });
  await send(member, path + "/" + requestId + "/complete", 200, {
    envelope: { ...DEFAULT_VAULT_WRAPPER.envelope, version: 2, binding: { vaultId, userId } },
  });
  return () => send(owner, organization + "/members/" + userId, 200, undefined, "DELETE");
}
