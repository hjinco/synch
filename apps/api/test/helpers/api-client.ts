import { expect } from "vitest";
import { z } from "zod";

export const DEFAULT_VAULT_WRAPPER = {
  kind: "password" as const,
  envelope: {
    version: 1,
    keyVersion: 1,
    kdf: {
      name: "argon2id",
      memoryKiB: 65_536,
      iterations: 3,
      parallelism: 1,
      salt: "MDEyMzQ1Njc4OWFiY2RlZg==",
    },
    wrap: {
      algorithm: "aes-256-gcm",
      nonce: "AAECAwQFBgcICQoL",
      ciphertext: "c3luY2h2YXVsdC13cmFwcGVkLXZhdWx0LWtleS12MS10ZXN0LWNpcGhlcnRleHQh",
    },
  },
};

export function uniqueId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function extractCookieHeader(response: Response): string {
  const cookie = response.headers.get("set-cookie");
  return cookie?.split(";")[0]?.trim() ?? "";
}

export type TestAccount = {
  email: string;
  password: string;
  name: string;
};

type AccountFixture = Omit<TestAccount, "name"> & {
  sessionCookie: string;
  userId: string;
};

export function createApiRequest(
  baseUrl: string | undefined,
  send: (request: Request) => Promise<Response>,
) {
  return (path: string, init: RequestInit = {}) => {
    const url = new URL(path, baseUrl);
    const headers = new Headers(init.headers);
    if (!headers.has("origin")) headers.set("origin", url.origin);
    if (!headers.has("referer")) headers.set("referer", `${url.origin}/`);
    return send(new Request(url.toString(), { ...init, headers }));
  };
}

const userResponse = z.object({ user: z.object({ id: z.string().min(1) }) });
const vaultResponse = z.object({
  vault: z.object({ id: z.string().min(1), organizationId: z.string().min(1), name: z.string() }),
});
const tokenResponse = z.object({
  token: z.string().min(1),
  vaultId: z.string(),
  localVaultId: z.string(),
  expiresAt: z.number(),
  syncFormatVersion: z.literal(2),
});

export function createTestApiClient(request: ReturnType<typeof createApiRequest>) {
  function post(path: string, body: unknown, cookie?: string) {
    const headers = new Headers({ "content-type": "application/json" });
    if (cookie) headers.set("cookie", cookie);
    return request(path, { method: "POST", headers, body: JSON.stringify(body) });
  }

  return {
    async signUpAccount(account: TestAccount): Promise<AccountFixture> {
      const signUp = await post("/v1/auth/sign-up/email", account);
      expect(signUp.status, "sign-up").toBe(200);
      const sessionCookie = extractCookieHeader(signUp);
      expect(sessionCookie, "sign-up session cookie").not.toBe("");
      const { user } = userResponse.parse(await signUp.json());

      const session = await request("/v1/auth/get-session", { headers: { cookie: sessionCookie } });
      expect(session.status, "get-session").toBe(200);
      expect(userResponse.parse(await session.json()).user.id).toBe(user.id);
      return { email: account.email, password: account.password, sessionCookie, userId: user.id };
    },

    async createVault(account: AccountFixture, name = uniqueId("vault")) {
      const response = await post(
        "/v1/vaults",
        { name, initialWrapper: DEFAULT_VAULT_WRAPPER },
        account.sessionCookie,
      );
      expect(response.status, "create-vault").toBe(201);
      const { vault } = vaultResponse.parse(await response.json());
      expect(vault.name).toBe(name.trim());
      return {
        ...account,
        vaultId: vault.id,
        organizationId: vault.organizationId,
        vaultName: vault.name,
      };
    },

    async issueSyncToken(sessionCookie: string, vaultId: string, localVaultId: string) {
      const response = await post("/v1/sync/token", { vaultId, localVaultId }, sessionCookie);
      expect(response.status, "issue-sync-token").toBe(200);
      const issued = tokenResponse.parse(await response.json());
      expect(issued.vaultId).toBe(vaultId.trim());
      expect(issued.localVaultId).toBe(localVaultId.trim());
      return issued;
    },
  };
}
