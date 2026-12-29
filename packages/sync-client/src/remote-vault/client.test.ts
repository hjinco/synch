import { expect, it } from "bun:test";
import { createPasswordWrappedRemoteVaultKey } from "@synch/vault-crypto";
import type { HttpClient } from "@synch/sync-transport/http";
import { RemoteVaultClient, VaultCreationUnconfirmedError } from "./client";

async function create(request: HttpClient["request"]) {
  const { envelope } = await createPasswordWrappedRemoteVaultKey("correct horse battery staple", {
    kdfOverrides: { memoryKiB: 8, iterations: 1, parallelism: 1 },
  });
  return new RemoteVaultClient({ request }).createRemoteVault("https://example.org", "token", {
    name: "Notes", initialWrapper: { kind: "password", envelope },
  });
}

it("distinguishes an unconfirmed creation from a definite rejection", async () => {
  await expect(create(async () => { throw new Error("Connection lost"); }))
    .rejects.toBeInstanceOf(VaultCreationUnconfirmedError);
  for (const status of [201, 408, 502]) {
    await expect(create(async () => ({ status, json: {} })))
      .rejects.toBeInstanceOf(VaultCreationUnconfirmedError);
  }
  await expect(create(async () => ({ status: 409, json: { error: "vault_name_exists" } })))
    .rejects.toMatchObject({ status: 409, code: "vault_name_exists" });
  await expect(create(async () => ({ status: 201, json: { vault: { id: "created" } } })))
    .resolves.toMatchObject({ vault: { id: "created" } });
});
