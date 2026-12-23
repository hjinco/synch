import {
  createPasswordWrappedRemoteVaultKey,
  unwrapRemoteVaultKeyWithPassword,
  type RemoteVaultKeyEnvelope,
} from "@synch/vault-crypto";
import type { SyncTokenResponse } from "@synch/sync-transport/access";
import { testEmail } from "./server";

export function signUpSession(baseUrl: string) {
  return session(baseUrl, "sign-up");
}

export function signInSession(baseUrl: string) {
  return session(baseUrl, "sign-in");
}

async function session(baseUrl: string, action: "sign-up" | "sign-in") {
  const response = await fetch(`${baseUrl}/v1/auth/${action}/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({
      email: testEmail,
      password: "sync e2e account password",
      name: "Sync E2E",
    }),
  });
  if (!response.ok) throw new Error(`${action}: ${response.status} ${await response.text()}`);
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
  const headers = { "content-type": "application/json", origin: baseUrl, cookie };
  const response = await fetch(`${baseUrl}/v1/vaults`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: crypto.randomUUID(),
      initialWrapper: { kind: "password", envelope: wrapped.envelope },
    }),
  });
  if (!response.ok) throw new Error(`Create vault: ${response.status} ${await response.text()}`);
  const { vault } = (await response.json()) as { vault: { id: string } };
  return attachVault(baseUrl, cookie, vault.id, wrapped.remoteVaultKey);
}

async function unlockVault(baseUrl: string, cookie: string, vaultId: string) {
  const headers = { "content-type": "application/json", origin: baseUrl, cookie };
  const response = await fetch(`${baseUrl}/v1/vaults/${vaultId}/bootstrap`, { headers });
  if (!response.ok) throw new Error(`Bootstrap: ${response.status}`);
  const body = (await response.json()) as { wrappers: { envelope: RemoteVaultKeyEnvelope }[] };
  return unwrapRemoteVaultKeyWithPassword(password, body.wrappers[0].envelope);
}

export async function openVault(baseUrl: string, cookie: string, vaultId: string) {
  return attachVault(baseUrl, cookie, vaultId, await unlockVault(baseUrl, cookie, vaultId));
}

/** Reattach a local test client to an already provisioned vault. */
export function attachVault(baseUrl: string, cookie: string, vaultId: string, key: Uint8Array) {
  const headers = { "content-type": "application/json", origin: baseUrl, cookie };
  return {
    id: vaultId,
    key,
    unlock: () => unlockVault(baseUrl, cookie, vaultId),
    async token(localVaultId: string): Promise<SyncTokenResponse> {
      const response = await fetch(`${baseUrl}/v1/sync/token`, {
        method: "POST",
        headers,
        body: JSON.stringify({ vaultId, localVaultId }),
      });
      if (!response.ok) throw new Error(`Token: ${response.status} ${await response.text()}`);
      return response.json() as Promise<SyncTokenResponse>;
    },
  };
}
export type TestVault = Awaited<ReturnType<typeof createVault>>;
