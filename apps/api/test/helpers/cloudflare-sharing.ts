import {
  encodeBase64,
  type KeyTransferContext,
  type KeyTransferEnvelope,
} from "../../web/vendor/vault-crypto.js";
import { jsonRequest } from "./api";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { VaultClientRequest } from "./vault-client.mjs";

export async function plus(organizationId: string) {
  await env.DB.prepare(
    "INSERT INTO polar_subscription (id, product_id, organization_id, polar_customer_id, polar_subscription_id, status, period_end) VALUES (?, 'test-plus-monthly', ?, ?, ?, 'active', ?)",
  )
    .bind(
      crypto.randomUUID(),
      organizationId,
      crypto.randomUUID(),
      crypto.randomUUID(),
      Date.now() + 86400000,
    )
    .run();
}

export async function clientOperation<T>(request: VaultClientRequest): Promise<T> {
  const client = (env as Env & { TEST_VAULT_CLIENT: Fetcher }).TEST_VAULT_CLIENT;
  const response = await client.fetch("https://client.test/", {
    method: "POST",
    body: JSON.stringify(request),
  });
  expect(response.ok).toBe(true);
  return response.json<T>();
}

export const mutation = (cookie: string, body?: unknown, method = "POST") => ({
  method,
  headers: { cookie, "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export async function startTransfer(path: string, cookie: string, id: string) {
  const receiver = await clientOperation<{ publicKey: string; privateKey: string }>({
    op: "receiver",
  });
  const result = await jsonRequest<{ vaultId: string; userId: string; accessVersion: number }>(
    path,
    mutation(cookie, { id, publicKey: receiver.publicKey }),
  );
  expect(result.response.status).toBe(201);
  const { vaultId, userId, accessVersion } = result.json!;
  const context: KeyTransferContext = { requestId: id, vaultId, userId, accessVersion };
  const key = encodeBase64(crypto.getRandomValues(new Uint8Array(32)));
  const envelope = await clientOperation<KeyTransferEnvelope>({
    op: "seal",
    key,
    publicKey: receiver.publicKey,
    context,
  });
  return { receiver, context, key, envelope };
}
