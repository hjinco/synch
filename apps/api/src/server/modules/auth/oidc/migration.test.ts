import { createClient } from "@libsql/client";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { SignJWT } from "jose";
import { expect, it, onTestFinished } from "vitest";

import { accountMigrations } from "../../../../../test/helpers/account-db";
import { createLibsqlDb } from "../../../../deploy/runtimes/bun/app-db";
import { createBetterAuth } from "../better-auth";
import { oidcAccountId } from "./account-id";

async function legacyAccounts() {
  const client = createClient({ url: ":memory:" });
  onTestFinished(() => client.close());
  const migrations = readMigrationFiles({ migrationsFolder: accountMigrations });
  await client.migrate(migrations.slice(0, 9).flatMap((migration) => migration.sql));
  await client.execute(
    "INSERT INTO user(id,name,email) VALUES ('a','A','a@example.org'),('b','B','b@example.org')",
  );
  async function add(user: string, provider: string, issuer: string, subject: string) {
    await client.execute({
      sql: "INSERT INTO account(id,user_id,provider_id,issuer,account_id,updated_at) VALUES (?,?,?,?,?,1)",
      args: [user + provider, user, provider, issuer, subject],
    });
  }
  return {
    client,
    add,
    upgrade: () => client.migrate(migrations[9]!.sql),
    removeLegacyIssuer: () => client.migrate(migrations[10]!.sql),
  };
}

it("migrates OIDC keys exactly as sign-in encodes them and preserves native provider IDs", async () => {
  const { client, add, upgrade } = await legacyAccounts();
  const sub = 'shared/"subject"\\1';
  for (const user of ["a", "b"]) await add(user, "oidc", `https://idp.test/${user}`, sub);
  await add("a", "credential", "local:credential", "a");
  await add("a", "google", "google", "42");
  await add("b", "github", "github", "42");
  await upgrade();

  async function key(issuer: string) {
    const token = await new SignJWT({ iss: issuer, sub })
      .setProtectedHeader({ alg: "HS256" })
      .sign(new Uint8Array(32));
    return oidcAccountId(token);
  }
  const result = await client.execute(
    "SELECT provider_id,user_id,account_id FROM account ORDER BY provider_id,user_id",
  );
  expect(result.rows.map((row) => [row.provider_id, row.user_id, row.account_id])).toEqual([
    ["credential", "a", "a"],
    ["github", "b", "42"],
    ["google", "a", "42"],
    ["oidc", "a", await key("https://idp.test/a")],
    ["oidc", "b", await key("https://idp.test/b")],
  ]);
});

it("rolls back conflicting native provider keys without merging owners", async () => {
  const { client, add, upgrade } = await legacyAccounts();
  await add("a", "google", "old", "42");
  await add("b", "google", "new", "42");
  await expect(upgrade()).rejects.toThrow(/unique/i);
  expect((await client.execute("SELECT issuer,account_id FROM account")).rows).toHaveLength(2);
});

it("keeps new managed accounts discoverable by the previous Worker during rollout", async () => {
  const { client, add, upgrade } = await legacyAccounts();
  await upgrade();
  // An old Worker still supplies the issuer. New Workers omit it.
  await add("a", "google", "https://accounts.google.com", "old");
  await client.execute(`INSERT INTO account(id,user_id,provider_id,account_id,updated_at) VALUES
		('g','a','google','42',1), ('h','b','github','42',1), ('p','a','credential','a',1)`);
  const rows = await client.execute("SELECT issuer,account_id,user_id FROM account ORDER BY id");
  expect(rows.rows.map((row) => [row.issuer, row.account_id, row.user_id])).toEqual([
    ["https://accounts.google.com", "old", "a"],
    ["https://accounts.google.com", "42", "a"],
    ["local:oauth:github", "42", "b"],
    ["local:credential", "a", "a"],
  ]);
  await expect(add("b", "google", "https://accounts.google.com", "42")).rejects.toThrow(/unique/i);
});

it("serves the same accounts before and after removing the legacy issuer in 0010", async () => {
  const { client, add, upgrade, removeLegacyIssuer } = await legacyAccounts();
  const issuer = "https://idp.test/team";
  await add("a", "oidc", issuer, "42");
  await add("a", "google", "https://accounts.google.com", "42");
  await upgrade();

  // The new Worker starts on 0009 and can create accounts before D1 migrates.
  const auth = createBetterAuth(createLibsqlDb(client), {
    baseURL: "http://localhost:8787",
    trustedOrigins: [],
    emailVerification: "disabled",
    devMode: false,
    secret: "a-long-test-secret-with-at-least-32-characters",
    allowedEmails: "owner@example.org",
  });
  const { internalAdapter } = await auth.$context;
  const credentials = { email: "owner@example.org", password: "migration-test-password" };
  const { user } = await auth.api.signUpEmail({ body: { ...credentials, name: "Owner" } });
  await internalAdapter.createAccount({ providerId: "github", accountId: "42", userId: "b" });

  async function checkOwners() {
    for (const [providerId, accountId, userId] of [
      ["google", "42", "a"],
      ["github", "42", "b"],
      ["oidc", JSON.stringify([issuer, "42"]), "a"],
    ] as const) {
      expect(await internalAdapter.findAccountByKey({ providerId, accountId })).toMatchObject({
        userId,
      });
    }
    expect((await auth.api.signInEmail({ body: credentials })).user.id).toBe(user.id);
  }

  await checkOwners();
  await removeLegacyIssuer();
  await checkOwners();
  const columns = await client.execute("PRAGMA table_info(account)");
  expect(columns.rows.map((row) => row.name)).not.toContain("issuer");
  expect(
    (
      await client.execute(`SELECT name FROM sqlite_master
		WHERE name IN ('account_legacy_social_issuer','account_issuer_accountId_idx')`)
    ).rows,
  ).toEqual([]);
  await expect(
    client.execute(`INSERT INTO account(id,user_id,provider_id,account_id,updated_at)
		VALUES ('duplicate','b','google','42',1)`),
  ).rejects.toThrow(/unique/i);
});
