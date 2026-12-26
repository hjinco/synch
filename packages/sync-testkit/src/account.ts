import { createPasswordWrappedRemoteVaultKey, unwrapRemoteVaultKeyWithPassword, type RemoteVaultKeyEnvelope } from "@synch/vault-crypto";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { testEmail } from "./server";

export function signUpSession(baseUrl: string) {
  return session(baseUrl, "sign-up");
}

export function signInSession(baseUrl: string) {
  return session(baseUrl, "sign-in");
}

interface RequestOptions {
  cookie?: string;
  body?: unknown;
}

async function request(baseUrl: string, path: string, action: string, { cookie, body }: RequestOptions) {
  const headers = new Headers({ "content-type": "application/json", origin: baseUrl });
  if (cookie) headers.set("cookie", cookie);
  const response = await fetch(baseUrl + path, {
    method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${action}: ${response.status} ${await response.text()}`);
  return response;
}

async function session(baseUrl: string, action: "sign-up" | "sign-in") {
  const response = await request(baseUrl, `/v1/auth/${action}/email`, action, {
    body: { email: testEmail, password: "sync e2e account password", name: "Sync E2E" },
  });
  const cookie = response.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error(`${action} did not issue a session`);
  return { cookie, bearer: response.headers.get("set-auth-token") };
}

export async function signUp(baseUrl: string) {
  return (await signUpSession(baseUrl)).cookie;
}

const password = "sync e2e vault password";
export async function createVault(baseUrl: string, cookie: string) {
  const wrapped = await createPasswordWrappedRemoteVaultKey(password);
  const response = await request(baseUrl, "/v1/vaults", "Create vault", {
    cookie, body: { name: crypto.randomUUID(), initialWrapper: { kind: "password", envelope: wrapped.envelope } },
  });
  const { vault } = await response.json() as { vault: { id: string } };
  return attachVault(baseUrl, cookie, vault.id, wrapped.remoteVaultKey);
}

async function unlockVault(baseUrl: string, cookie: string, vaultId: string) {
  const response = await request(baseUrl, `/v1/vaults/${vaultId}/bootstrap`, "Bootstrap", { cookie });
  const body = await response.json() as { wrappers?: { kind: string; envelope: RemoteVaultKeyEnvelope }[] };
  const wrapper = body.wrappers?.find(item => item.kind === "password");
  if (!wrapper?.envelope) throw new Error("Bootstrap: missing password wrapper");
  return unwrapRemoteVaultKeyWithPassword(password, wrapper.envelope);
}

export async function openVault(baseUrl: string, cookie: string, vaultId: string) {
  return attachVault(baseUrl, cookie, vaultId, await unlockVault(baseUrl, cookie, vaultId));
}

/** Reattach a local test client to an already provisioned vault. */
export function attachVault(baseUrl: string, cookie: string, vaultId: string, key: Uint8Array) {
  return {
    id: vaultId, key,
    unlock: () => unlockVault(baseUrl, cookie, vaultId),
    async token(localVaultId: string): Promise<SyncTokenResponse> {
      const response = await request(baseUrl, "/v1/sync/token", "Token", {
        cookie, body: { vaultId, localVaultId },
      });
      return response.json() as Promise<SyncTokenResponse>;
    },
  };
}
export type TestVault = Awaited<ReturnType<typeof createVault>>;
