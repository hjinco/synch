import { env } from "cloudflare:workers";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

import { createDb } from "../../../src/deploy/runtimes/cloudflare/app-db";
import * as schema from "../../../src/server/db/d1";
import { uniqueId } from "../../helpers/api";
import type { FakeIdp } from "../../helpers/fake-idp";
import {
  apiOrigin,
  completeOidcCallback,
  setCookieHeader,
  setUpFakeIdp,
  signIdTokenForCallback,
  startOidcSignIn,
} from "./oidc-helpers";
import { requestWithEnv, type RuntimeTestEnv } from "./helpers";

const OIDC_CLIENT_SECRET = "test-oidc-client-secret";
const PASSWORD = "supersecret123";

// Linking follows the same policy as the built-in social providers: an IdP
// sign-in links into the local row owning the asserted email only when the
// IdP asserts email_verified, and an unverified assertion is rejected outright.
// Community deployments never verify email locally, so a pre-registered
// password row is linked without local verification there.
//
// Assertions query `schema.user`/`schema.account` directly: a session alone
// cannot distinguish "linked into the pre-existing user" from "created a
// second user with the same email" - only row identity can.
describe("OIDC account linking", () => {
  it("links a verified OIDC sign-in into a pre-registered, unverified password account with the same email", async () => {
    const idp = await setUpFakeIdp();
    const email = `${uniqueId("victim")}@example.com`;
    const testEnv = oidcTestEnv(idp, email);

    const signUp = await signUpPassword(testEnv, email);
    expect(signUp.status).toBe(200);

    const [preRegisteredUser] = await findUserRowsByEmail(email);
    if (!preRegisteredUser) {
      throw new Error("pre-registered user row was not created");
    }

    const sub = uniqueId("oidc-sub");
    const authorize = await startOidcSignIn(testEnv);
    signIdTokenForCallback(idp, authorize, {
      sub,
      email,
      emailVerified: true,
    });
    const callback = await completeOidcCallback(testEnv, authorize);
    expect(callback.status).toBe(302);

    const linkedAccounts = await findOidcAccountRowsBySubject(idp.issuer, sub);
    expect(linkedAccounts).toHaveLength(1);
    expect(linkedAccounts[0]?.userId).toBe(preRegisteredUser.id);

    const session = await requestWithEnv("/v1/auth/get-session", testEnv, {
      headers: { cookie: setCookieHeader(callback) },
    });
    expect(session.status).toBe(200);
    const sessionJson = (await session.json()) as { user?: { id?: string } } | null;
    expect(sessionJson?.user?.id).toBe(preRegisteredUser.id);
  });

  it("keeps identical subjects from different issuer paths in separate accounts", async () => {
    const origin = `https://${uniqueId("tenant-host")}.idp.test`;
    const sub = uniqueId("shared-subject");
    const users: string[] = [];
    for (const tenant of ["tenant-a", "tenant-b"]) {
      const idp = await setUpFakeIdp(`${origin}/${tenant}`);
      const testEnv = oidcTestEnv(idp);
      const email = `${uniqueId(tenant)}@example.com`;
      const authorize = await startOidcSignIn(testEnv);
      signIdTokenForCallback(idp, authorize, { sub, email });
      const callback = await completeOidcCallback(testEnv, authorize);
      const session = await requestWithEnv("/v1/auth/get-session", testEnv, {
        headers: { cookie: setCookieHeader(callback) },
      });
      const body = (await session.json()) as { user: { id: string; email: string } };
      expect(body.user.email).toBe(email);
      users.push(body.user.id);
      const accounts = await findOidcAccountRowsBySubject(idp.issuer, sub);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]?.userId).toBe(body.user.id);
    }
    expect(users[0]).not.toBe(users[1]);
  });

  it("recognizes a migrated account by issuer and subject even when the email changes", async () => {
    const idp = await setUpFakeIdp(`https://${uniqueId("migration")}.idp.test/tenant`);
    const sub = uniqueId("migration-sub");
    const userId = uniqueId("existing-user");
    const db = createDb(env.DB);
    await db.insert(schema.user).values({
      id: userId,
      name: "Existing user",
      email: `${userId}@example.com`,
      emailVerified: true,
    });
    await env.DB.prepare(
      "INSERT INTO account (id, provider_id, account_id, user_id, updated_at) VALUES (?, 'oidc', json_array(?, ?), ?, ?)",
    )
      .bind(uniqueId("account"), idp.issuer, sub, userId, Date.now())
      .run();

    const testEnv = oidcTestEnv(idp);
    const authorize = await startOidcSignIn(testEnv);
    signIdTokenForCallback(idp, authorize, { sub, email: `${uniqueId("changed")}@example.com` });
    const callback = await completeOidcCallback(testEnv, authorize);
    const session = await requestWithEnv("/v1/auth/get-session", testEnv, {
      headers: { cookie: setCookieHeader(callback) },
    });
    expect(await session.json()).toMatchObject({ user: { id: userId } });
  });

  it("promotes the local row to emailVerified: true after the first successful link", async () => {
    const idp = await setUpFakeIdp();
    const email = `${uniqueId("promote")}@example.com`;
    const testEnv = oidcTestEnv(idp, email);

    const signUp = await signUpPassword(testEnv, email);
    expect(signUp.status).toBe(200);

    const [beforeLink] = await findUserRowsByEmail(email);
    if (!beforeLink) {
      throw new Error("pre-registered user row was not created");
    }
    expect(beforeLink.emailVerified).toBe(false);

    const authorize = await startOidcSignIn(testEnv);
    signIdTokenForCallback(idp, authorize, {
      sub: uniqueId("oidc-sub"),
      email,
      emailVerified: true,
    });
    const callback = await completeOidcCallback(testEnv, authorize);
    expect(callback.status).toBe(302);

    const [afterLink] = await findUserRowsByEmail(email);
    expect(afterLink?.id).toBe(beforeLink.id);
    expect(afterLink?.emailVerified).toBe(true);
  });

  it("creates a fresh user for an OIDC identity with no matching local row", async () => {
    const idp = await setUpFakeIdp();
    const testEnv = oidcTestEnv(idp);
    const freshEmail = `${uniqueId("fresh-oidc")}@idp.example`;
    const sub = uniqueId("oidc-sub");

    const authorize = await startOidcSignIn(testEnv);
    signIdTokenForCallback(idp, authorize, { sub, email: freshEmail, emailVerified: true });
    const callback = await completeOidcCallback(testEnv, authorize);
    expect(callback.status).toBe(302);

    const matchingUsers = await findUserRowsByEmail(freshEmail);
    expect(matchingUsers).toHaveLength(1);
    const [createdUser] = matchingUsers;
    if (!createdUser) {
      throw new Error("expected a freshly created user row");
    }

    const linkedAccount = await findOidcAccountRowsBySubject(idp.issuer, sub);
    expect(linkedAccount).toHaveLength(1);
    expect(linkedAccount[0]?.providerId).toBe("oidc");
    expect(linkedAccount[0]?.userId).toBe(createdUser.id);
  });

  it("rejects an OIDC sign-in into an existing account when the IdP asserts email_verified: false", async () => {
    const idp = await setUpFakeIdp();
    const email = `${uniqueId("unverified-claim")}@example.com`;
    const testEnv = oidcTestEnv(idp, email);
    const sub = uniqueId("oidc-sub");

    const signUp = await signUpPassword(testEnv, email);
    expect(signUp.status).toBe(200);

    const authorize = await startOidcSignIn(testEnv);
    signIdTokenForCallback(idp, authorize, { sub, email, emailVerified: false });
    const callback = await completeOidcCallback(testEnv, authorize);

    expect(callbackErrorCode(callback)).not.toBeNull();
    expect(setCookieHeader(callback)).not.toContain("session_token");
    expect(await findOidcAccountRowsBySubject(idp.issuer, sub)).toHaveLength(0);
  });

  it("rejects an OIDC sign-up when the IdP asserts email_verified: false", async () => {
    const idp = await setUpFakeIdp();
    const testEnv = oidcTestEnv(idp);
    const email = `${uniqueId("unverified-signup")}@idp.example`;
    const sub = uniqueId("oidc-sub");

    const authorize = await startOidcSignIn(testEnv);
    signIdTokenForCallback(idp, authorize, { sub, email, emailVerified: false });
    const callback = await completeOidcCallback(testEnv, authorize);

    expect(callbackErrorCode(callback)).toBe("email_not_verified");
    expect(await findUserRowsByEmail(email)).toHaveLength(0);
    expect(await findOidcAccountRowsBySubject(idp.issuer, sub)).toHaveLength(0);
  });
});

function oidcTestEnv(idp: FakeIdp, allowedEmail = "owner@example.com"): RuntimeTestEnv {
  return {
    ...env,
    target: "community",
    AUTH_ALLOWED_EMAILS: allowedEmail,
    OIDC_DISCOVERY_URL: idp.discoveryUrl,
    OIDC_CLIENT_ID: idp.clientId,
    OIDC_CLIENT_SECRET,
  };
}

function callbackErrorCode(response: Response): string | null {
  const location = response.headers.get("location");
  return location ? new URL(location, apiOrigin()).searchParams.get("error") : null;
}

async function signUpPassword(testEnv: RuntimeTestEnv, email: string): Promise<Response> {
  return await requestWithEnv("/v1/auth/sign-up/email", testEnv, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Pre-registered account", email, password: PASSWORD }),
  });
}

async function findUserRowsByEmail(email: string): Promise<(typeof schema.user.$inferSelect)[]> {
  const db = createDb(env.DB);
  return await db.select().from(schema.user).where(eq(schema.user.email, email));
}

async function findOidcAccountRowsBySubject(
  issuer: string,
  sub: string,
): Promise<(typeof schema.account.$inferSelect)[]> {
  const db = createDb(env.DB);
  return await db
    .select()
    .from(schema.account)
    .where(
      and(
        eq(schema.account.providerId, "oidc"),
        eq(schema.account.accountId, JSON.stringify([issuer, sub])),
      ),
    );
}
