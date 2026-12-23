import { testId } from "../helpers/uuid";
import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { SHARING_REFRESH_CRON } from "../../src/deploy/runtimes/cloudflare/sharing-refresh";
import { blobObjectKey } from "../../src/server/platform/blob/object-key";
import { eq } from "drizzle-orm";

import { createDb } from "../../src/deploy/runtimes/cloudflare/app-db";
import * as schema from "../../src/server/db/d1";
import community, {
  createCommunityApp,
} from "../../src/deploy/targets/cloudflare-community/worker";
import { createVaultStore } from "../../src/server/modules/vault/storage";
import {
  DEFAULT_VAULT_WRAPPER,
  issueSyncToken,
  jsonRequest,
  signUpAccount,
  signUpAndCreateVault,
} from "../helpers/api";

describe("vault integration", () => {
  it("lists the vault created by the authenticated user", async () => {
    const primary = await signUpAndCreateVault();

    const listed = await jsonRequest<{
      vaults: Array<{
        id: string;
        organizationId: string;
        name: string;
        activeKeyVersion: number;
      }>;
    }>("/v1/vaults", {
      headers: {
        cookie: primary.sessionCookie,
      },
    });

    expect(listed.response.status).toBe(200);
    expect(Array.isArray(listed.json?.vaults)).toBe(true);
    expect(listed.json?.vaults.some((vault) => vault.id === primary.vaultId)).toBe(true);
    expect(listed.json?.vaults.find((vault) => vault.id === primary.vaultId)?.name).toBe(
      primary.vaultName,
    );
    expect(listed.json?.vaults.find((vault) => vault.id === primary.vaultId)?.organizationId).toBe(
      primary.organizationId,
    );
    expect(
      listed.json?.vaults.find((vault) => vault.id === primary.vaultId)?.activeKeyVersion,
    ).toBe(1);
  });

  it("scopes vault listings to the requested organization and account", async () => {
    const first = await signUpAndCreateVault();
    const other = await signUpAndCreateVault();
    const list = async (organizationId: string) => {
      const query = new URLSearchParams({ organizationId, includeDeleting: "true" });
      const result = await jsonRequest<{ vaults: { id: string }[] }>(
        `/v1/vaults?${query.toString()}`,
        {
          headers: { cookie: first.sessionCookie },
        },
      );
      expect(result.response.status).toBe(200);
      return result.json?.vaults.map((vault) => vault.id);
    };
    expect(await list(first.organizationId)).toEqual([first.vaultId]);
    expect(await list(other.organizationId)).toEqual([]);
  });

  it("returns the visible wrappers in the bootstrap response", async () => {
    const primary = await signUpAndCreateVault();

    const bootstrap = await jsonRequest<{
      vault: { id: string; organizationId: string; name: string; activeKeyVersion: number };
      wrappers: Array<{
        kind: string;
        keyVersion: number;
        envelope: { kdf: { name: string } };
      }>;
    }>(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/bootstrap`, {
      headers: {
        cookie: primary.sessionCookie,
      },
    });

    expect(bootstrap.response.status).toBe(200);
    expect(bootstrap.json?.vault.id).toBe(primary.vaultId);
    expect(bootstrap.json?.vault.organizationId).toBe(primary.organizationId);
    expect(bootstrap.json?.vault.name).toBe(primary.vaultName);
    expect(bootstrap.json?.vault.activeKeyVersion).toBe(1);
    expect(bootstrap.json?.wrappers).toHaveLength(1);
    expect(bootstrap.json?.wrappers[0]?.kind).toBe("password");
    expect(bootstrap.json?.wrappers[0]?.keyVersion).toBe(1);
    expect(bootstrap.json?.wrappers[0]?.envelope.kdf.name).toBe("argon2id");
  });

  it.each([
    {
      name: "excessive Argon2 memory",
      mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
        wrapper.envelope.kdf.memoryKiB = 1_048_576;
      },
    },
    {
      name: "invalid salt base64",
      mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
        wrapper.envelope.kdf.salt = "not-base64";
      },
    },
    {
      name: "incorrect nonce length",
      mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
        wrapper.envelope.wrap.nonce = "AAECAwQFBgc=";
      },
    },
    {
      name: "incorrect ciphertext length",
      mutate: (wrapper: typeof DEFAULT_VAULT_WRAPPER) => {
        wrapper.envelope.wrap.ciphertext =
          "c3luY3ZhdWx0LXdyYXBwZWQtdmF1bHQta2V5LXYxLXRlc3QtY2lwaGVydGV4dA==";
      },
    },
  ])("rejects an unsafe vault key envelope: $name", async ({ mutate }) => {
    const account = await signUpAccount();
    const wrapper = structuredClone(DEFAULT_VAULT_WRAPPER);
    mutate(wrapper);

    const created = await jsonRequest("/v1/vaults", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: account.sessionCookie,
      },
      body: JSON.stringify({
        name: "Unsafe envelope",
        initialWrapper: wrapper,
      }),
    });

    expect(created.response.status).toBe(400);
  });

  it("rejects sync token issuance for another user's vault", async () => {
    const primary = await signUpAndCreateVault();
    const secondary = await signUpAndCreateVault();

    const denied = await jsonRequest("/v1/sync/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: primary.sessionCookie,
      },
      body: JSON.stringify({
        vaultId: secondary.vaultId,
        localVaultId: testId("foreign-local-vault"),
      }),
    });

    expect(denied.response.status).toBe(403);
  });

  it("deletes a vault and immediately denies future access", async () => {
    const primary = await signUpAndCreateVault();

    const key = blobObjectKey(primary.vaultId, testId("old-blob"));
    await env.SYNC_BLOBS.put(key, "encrypted payload");
    const previousToken = await issueSyncToken(
      primary.sessionCookie,
      primary.vaultId,
      testId("existing-device"),
    );

    const deleted = await jsonRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}`, {
      method: "DELETE",
      headers: {
        cookie: primary.sessionCookie,
      },
    });
    expect(deleted.response.status).toBe(200);
    expect(deleted.json).toEqual({
      vault: {
        id: primary.vaultId,
        deletionStatus: "deleted",
      },
    });

    expect(await env.SYNC_BLOBS.head(key)).toBeNull();
    expect(
      await env.DB.prepare("SELECT id FROM vault WHERE id = ?").bind(primary.vaultId).first(),
    ).toBeNull();
    expect(
      await env.DB.prepare("SELECT vault_id FROM vault_purge_job WHERE vault_id = ?")
        .bind(primary.vaultId)
        .first(),
    ).toBeNull();
    const staleSocket = await jsonRequest(`/v1/vaults/${primary.vaultId}/socket`, {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `synch.v1, synch.auth.${previousToken.token}`,
      },
    });
    expect(staleSocket.response.status).toBe(403);

    const listed = await jsonRequest<{
      vaults: Array<{ id: string; name: string }>;
    }>("/v1/vaults", {
      headers: {
        cookie: primary.sessionCookie,
      },
    });
    expect(listed.response.status).toBe(200);
    expect(listed.json?.vaults.some((vault) => vault.id === primary.vaultId)).toBe(false);

    const bootstrap = await jsonRequest(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}/bootstrap`,
      {
        headers: {
          cookie: primary.sessionCookie,
        },
      },
    );
    expect(bootstrap.response.status).toBe(403);

    const issued = await jsonRequest("/v1/sync/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: primary.sessionCookie,
      },
      body: JSON.stringify({
        vaultId: primary.vaultId,
        localVaultId: testId("deleted-local-vault"),
      }),
    });
    expect(issued.response.status).toBe(403);
  });

  it("recovers a failed delete request on a later maintenance run", async () => {
    const owner = await signUpAndCreateVault();
    const testEnv = { ...env, AUTH_ALLOWED_EMAILS: owner.email };
    const unavailable = {
      ...testEnv,
      SYNC_COORDINATOR: {
        getByName: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
      } as unknown as typeof env.SYNC_COORDINATOR,
    };
    const deleted = await jsonRequestWithEnv(`/v1/vaults/${owner.vaultId}`, unavailable, {
      method: "DELETE",
      headers: { cookie: owner.sessionCookie },
    });
    expect(deleted.response.status).toBe(202);
    expect(deleted.json).toEqual({ vault: { id: owner.vaultId, deletionStatus: "failed" } });
    const job = env.DB.prepare(
      "SELECT attempt, status FROM vault_purge_job WHERE vault_id = ?",
    ).bind(owner.vaultId);
    expect(await job.first()).toEqual({ attempt: 1, status: "failed" });

    await env.DB.prepare("UPDATE vault_purge_job SET available_at = 0 WHERE vault_id = ?")
      .bind(owner.vaultId)
      .run();
    await community.scheduled(createScheduledController({ cron: SHARING_REFRESH_CRON }), testEnv);
    expect(await job.first()).toBeNull();
    expect(
      await env.DB.prepare("SELECT id FROM vault WHERE id = ?").bind(owner.vaultId).first(),
    ).toBeNull();
  });

  it("deletes a vault in self-hosted mode without queue bindings", async () => {
    const primary = await signUpAndCreateVault("Self Hosted Delete");
    const selfHostedEnv = {
      ...env,
      AUTH_ALLOWED_EMAILS: primary.email,
      POLICY_REFRESH_QUEUE: undefined,
    } as unknown as Env;

    const deleted = await jsonRequestWithEnv(
      `/v1/vaults/${encodeURIComponent(primary.vaultId)}`,
      selfHostedEnv,
      {
        method: "DELETE",
        headers: {
          cookie: primary.sessionCookie,
        },
      },
    );
    expect(deleted.response.status).toBe(200);
    expect(deleted.json).toEqual({
      vault: {
        id: primary.vaultId,
        deletionStatus: "deleted",
      },
    });

    const listed = await jsonRequestWithEnv<{ vaults: Array<{ id: string }> }>(
      "/v1/vaults",
      selfHostedEnv,
      {
        headers: {
          cookie: primary.sessionCookie,
        },
      },
    );
    expect(listed.response.status).toBe(200);
    expect(listed.json?.vaults.some((vault) => vault.id === primary.vaultId)).toBe(false);
  });

  it("rejects vault deletion without manage access", async () => {
    const primary = await signUpAndCreateVault();
    const secondary = await signUpAccount();

    const deleted = await jsonRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}`, {
      method: "DELETE",
      headers: {
        cookie: secondary.sessionCookie,
      },
    });
    expect(deleted.response.status).toBe(403);

    const listed = await jsonRequest<{
      vaults: Array<{ id: string; name: string }>;
    }>("/v1/vaults", {
      headers: {
        cookie: primary.sessionCookie,
      },
    });
    expect(listed.json?.vaults.some((vault) => vault.id === primary.vaultId)).toBe(true);
  });

  it("does not count deleted vaults against the free plan vault limit", async () => {
    const primary = await signUpAndCreateVault("Archive");

    const deleted = await jsonRequest(`/v1/vaults/${encodeURIComponent(primary.vaultId)}`, {
      method: "DELETE",
      headers: {
        cookie: primary.sessionCookie,
      },
    });
    expect(deleted.response.status).toBe(200);

    const created = await jsonRequest<{ vault: { id: string; name: string } }>("/v1/vaults", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: primary.sessionCookie,
      },
      body: JSON.stringify({
        name: "Replacement",
        initialWrapper: DEFAULT_VAULT_WRAPPER,
      }),
    });
    expect(created.response.status).toBe(201);
    expect(created.json?.vault.name).toBe("Replacement");
  });

  it("rejects duplicate active vault names in the same organization", async () => {
    const primary = await signUpAndCreateVault("Shared Name");
    const duplicate = await jsonRequestWithEnv<{ vault: { id: string; name: string } }>(
      "/v1/vaults",
      { ...env, AUTH_ALLOWED_EMAILS: primary.email },
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: primary.sessionCookie,
        },
        body: JSON.stringify({
          name: "Shared Name",
          initialWrapper: DEFAULT_VAULT_WRAPPER,
        }),
      },
    );

    expect(duplicate.response.status).toBe(409);
    expect(duplicate.text).toContain("vault_name_exists");
  });

  it("rolls back vault creation when the initial wrapper cannot be stored", async () => {
    const account = await signUpAccount();
    const db = createDb(env.DB);
    const repository = createVaultStore(db);
    const organizationId = await repository.readDefaultOrganizationIdForUser(account.userId);
    if (!organizationId) {
      throw new Error("test account is missing an organization");
    }
    const vaultName = `Atomic Vault ${crypto.randomUUID()}`;

    await env.DB.prepare(`CREATE TRIGGER fail_initial_wrapper BEFORE INSERT ON vault_key_wrapper
			BEGIN SELECT RAISE(ABORT, 'initial wrapper write failed'); END`).run();
    try {
      await expect(
        repository.createVaultForUser(
          account.userId,
          organizationId,
          vaultName,
          DEFAULT_VAULT_WRAPPER,
        ),
      ).rejects.toThrow("initial wrapper write failed");
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_initial_wrapper").run();
    }

    const rows = await db
      .select({ id: schema.vault.id })
      .from(schema.vault)
      .where(eq(schema.vault.name, vaultName));

    expect(rows).toEqual([]);
  });

  it("allows the same vault name in different organizations", async () => {
    const first = await signUpAndCreateVault("Reusable Name");
    const second = await signUpAndCreateVault("Reusable Name");

    expect(first.organizationId).not.toBe(second.organizationId);
    expect(first.vaultName).toBe(second.vaultName);
  });

  it("lists organization vaults before key approval but denies sync", async () => {
    const primary = await signUpAndCreateVault();
    const secondary = await signUpAndCreateVault();

    await addOrganizationMember(primary.organizationId, secondary.userId);

    const listed = await jsonRequest<{
      vaults: Array<{ id: string; name: string; activeKeyVersion: number }>;
    }>("/v1/vaults", {
      headers: {
        cookie: secondary.sessionCookie,
      },
    });

    expect(listed.response.status).toBe(200);
    expect(listed.json?.vaults.some((vault) => vault.id === primary.vaultId)).toBe(true);

    const denied = await jsonRequest("/v1/sync/token", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: secondary.sessionCookie,
      },
      body: JSON.stringify({
        vaultId: primary.vaultId,
        localVaultId: testId("member-local-vault"),
      }),
    });
    expect(denied.response.status).toBe(403);
  });

  it("rejects the legacy member-wrapper endpoint so it cannot bypass key approval", async () => {
    const primary = await signUpAndCreateVault();
    const secondary = await signUpAccount();

    await addOrganizationMember(primary.organizationId, secondary.userId);

    const grant = await jsonRequest<{
      wrapper: { vaultId: string; userId: string | null; kind: string };
    }>(`/v1/vaults/${encodeURIComponent(primary.vaultId)}/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: primary.sessionCookie,
      },
      body: JSON.stringify({
        userId: secondary.userId,
        role: "member",
        memberWrapper: {
          kind: "member",
          envelope: DEFAULT_VAULT_WRAPPER.envelope,
        },
      }),
    });
    expect(grant.response.status).toBe(410);
    const bootstrap = await jsonRequest(`/v1/vaults/${primary.vaultId}/bootstrap`, {
      headers: { cookie: secondary.sessionCookie },
    });
    expect(bootstrap.response.status).toBe(403);
  });

  it("rejects a second vault on the free plan", async () => {
    const primary = await signUpAndCreateVault("Personal");
    const duplicate = await jsonRequest<{ vault: { id: string; name: string } }>("/v1/vaults", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: primary.sessionCookie,
      },
      body: JSON.stringify({
        name: "Personal",
        initialWrapper: DEFAULT_VAULT_WRAPPER,
      }),
    });

    expect(duplicate.response.status).toBe(403);
    expect(duplicate.text).toContain("vault_limit_exceeded");
  });

  it("allows a second vault when the API runs in self-hosted mode", async () => {
    const primary = await signUpAndCreateVault("Self Hosted Personal");
    const duplicate = await jsonRequestWithEnv<{ vault: { id: string; name: string } }>(
      "/v1/vaults",
      { ...env, AUTH_ALLOWED_EMAILS: primary.email },
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: primary.sessionCookie,
        },
        body: JSON.stringify({
          name: "Self Hosted Work",
          initialWrapper: DEFAULT_VAULT_WRAPPER,
        }),
      },
    );

    expect(duplicate.response.status).toBe(201);
    expect(duplicate.json?.vault.name).toBe("Self Hosted Work");
  });
});

async function jsonRequestWithEnv<T = unknown>(
  path: string,
  testEnv: Env,
  init: RequestInit = {},
): Promise<{ response: Response; json: T | null; text: string }> {
  const url = new URL(path, process.env.BETTER_AUTH_URL);
  const headers = new Headers(init.headers ?? {});
  if (!headers.has("origin")) {
    headers.set("origin", url.origin);
  }
  if (!headers.has("referer")) {
    headers.set("referer", `${url.origin}/`);
  }

  const request = new Request(url.toString(), {
    ...init,
    headers,
  });
  const response = await createCommunityApp(testEnv, request).fetch(request);
  const text = await response.text();

  return {
    response,
    text,
    json: text ? (JSON.parse(text) as T) : null,
  };
}

async function addOrganizationMember(
  organizationId: string,
  userId: string,
  role = "member",
): Promise<void> {
  await env.DB.prepare(
    [
      "INSERT INTO member (id, organization_id, user_id, role, created_at)",
      "VALUES (?, ?, ?, ?, ?)",
    ].join(" "),
  )
    .bind(`member-${crypto.randomUUID()}`, organizationId, userId, role, Date.now())
    .run();
}
