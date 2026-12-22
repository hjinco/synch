import { env } from "cloudflare:workers";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "../../src/deploy/runtimes/cloudflare/app-db";
import * as s from "../../src/server/db/d1";
import {
  SYNC_WEBSOCKET_PROTOCOL,
  SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX,
} from "../../src/server/modules/sync";
import {
  apiRequest,
  issueSyncToken,
  signUpAccount,
  signUpAndCreateVault,
  uniqueId,
} from "../helpers/api";
import { mutation, plus } from "../helpers/cloudflare-sharing";
import { testId } from "../helpers/uuid";
import { requestWithEnv, type RuntimeTestEnv } from "./auth/helpers";
import {
  completeOidcCallback,
  setCookieHeader,
  setUpFakeIdp,
  signIdTokenForCallback,
  startOidcSignIn,
} from "./auth/oidc-helpers";

function community(email: string): RuntimeTestEnv {
  return { ...env, target: "community", AUTH_ALLOWED_EMAILS: email };
}

describe("account deletion on D1", () => {
  it("requires a browser login, trusted origin and explicit confirmation for the signed-in user", async () => {
    const { email, sessionCookie: cookie, userId } = await signUpAccount();
    const testEnv = community(email);
    const remove = (body: unknown, headers: Record<string, string> = {}) =>
      requestWithEnv("/v1/account", testEnv, {
        method: "DELETE",
        headers: { cookie, "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    const unsigned = await requestWithEnv("/v1/account/deletion", testEnv);
    expect(unsigned.status).toBe(401);
    expect(unsigned.headers.get("Cache-Control")).toBe("no-store");
    const status = await requestWithEnv("/v1/account/deletion", testEnv, { headers: { cookie } });
    expect(status.headers.get("Cache-Control")).toBe("no-store");
    expect(await status.json()).toMatchObject({
      userId,
      canDelete: true,
      joinedOrganizationCount: 0,
    });
    const confirmed = { confirmUserId: userId, confirmEmail: email };
    expect((await remove(confirmed, { origin: "https://untrusted.example" })).status).toBe(403);
    expect((await remove(confirmed, { authorization: "Bearer test" })).status).toBe(403);
    expect((await remove({ ...confirmed, userId: "other" })).status).toBe(400);
    expect((await remove({ confirmEmail: email })).status).toBe(400);
    expect((await remove({ confirmUserId: userId })).status).toBe(400);
    const wrongEmail = await remove({ ...confirmed, confirmEmail: "other@test.invalid" });
    expect(wrongEmail.status).toBe(400);
    expect(await wrongEmail.json()).toMatchObject({ error: "email_mismatch" });
  });

  it("keeps older sessions signed in but requires a fresh login before deleting", async () => {
    const { email, password, sessionCookie: cookie, userId } = await signUpAccount();
    const testEnv = community(email);
    const db = createDb(env.DB);
    await db
      .update(s.session)
      .set({ createdAt: new Date(Date.now() - 3600000) })
      .where(eq(s.session.userId, userId));
    const status = await requestWithEnv("/v1/account/deletion", testEnv, { headers: { cookie } });
    expect(await status.json()).toMatchObject({ canDelete: false, requiresReauthentication: true });
    const remove = (session: string) =>
      requestWithEnv(
        "/v1/account",
        testEnv,
        mutation(session, { confirmUserId: userId, confirmEmail: email }, "DELETE"),
      );
    const blocked = await remove(cookie);
    expect(blocked.status).toBe(401);
    expect(await blocked.json()).toMatchObject({ error: "reauthentication_required" });
    expect(blocked.headers.getSetCookie()).toEqual([]);
    const session = await requestWithEnv("/v1/auth/get-session", testEnv, { headers: { cookie } });
    expect(await session.json()).toMatchObject({ user: { id: userId } });

    const logout = await requestWithEnv("/v1/auth/sign-out", testEnv, mutation(cookie, {}));
    expect(logout.status).toBe(200);
    const login = await requestWithEnv(
      "/v1/auth/sign-in/email",
      testEnv,
      mutation("", { email, password }),
    );
    expect(login.status).toBe(200);
    const deleted = await remove(setCookieHeader(login));
    expect(deleted.status).toBe(204);
    expect(deleted.headers.getSetCookie()).toContainEqual(
      expect.stringMatching(/last_used_login_method=;.*max-age=0/i),
    );
  });

  it("disconnects the departing user and preserves access to the other organization's vault", async () => {
    const owner = await signUpAndCreateVault();
    const account = await signUpAccount();
    await plus(owner.organizationId);
    const db = createDb(env.DB);
    await db.insert(s.member).values({
      id: crypto.randomUUID(),
      userId: account.userId,
      organizationId: owner.organizationId,
      role: "admin",
      createdAt: new Date(),
    });
    await db
      .insert(s.vaultMembership)
      .values({ userId: account.userId, vaultId: owner.vaultId, status: "active" });
    const { token } = await issueSyncToken(
      account.sessionCookie,
      owner.vaultId,
      testId("departing"),
    );
    const endpoint = "/v1/vaults/" + owner.vaultId;
    const connected = await apiRequest(endpoint + "/socket", {
      headers: {
        Upgrade: "websocket",
        "Sec-WebSocket-Protocol": `${SYNC_WEBSOCKET_PROTOCOL}, ${SYNC_WEBSOCKET_AUTH_PROTOCOL_PREFIX}${token}`,
      },
    });
    expect(connected.status).toBe(101);
    const socket = connected.webSocket!;
    socket.accept();
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code)),
    );
    const result = await requestWithEnv(
      "/v1/account",
      community(account.email),
      mutation(
        account.sessionCookie,
        { confirmUserId: account.userId, confirmEmail: account.email },
        "DELETE",
      ),
    );
    expect(result.status).toBe(204);
    expect(result.headers.get("set-cookie")).toMatch(/session_token=;.*max-age=0/i);
    expect(await closed).toBe(1012);
    expect(
      (
        await apiRequest("/v1/sync/transfers/" + testId("old-transfer"), {
          headers: { authorization: "Bearer " + token },
        })
      ).status,
    ).toBe(403);
    expect(
      (await apiRequest(endpoint + "/bootstrap", { headers: { cookie: owner.sessionCookie } }))
        .status,
    ).toBe(200);
    expect(
      await db
        .select()
        .from(s.sharingRevocation)
        .where(eq(s.sharingRevocation.vaultId, owner.vaultId)),
    ).toEqual([]);
    expect(await db.select().from(s.account).where(eq(s.account.userId, account.userId))).toEqual(
      [],
    );
  });

  it("uses stored subscriptions without a Polar token and waits for expiry", async () => {
    const account = await signUpAccount();
    const testEnv = { ...env, POLAR_ACCESS_TOKEN: "" };
    const check = () =>
      requestWithEnv("/v1/account/deletion", testEnv, {
        headers: { cookie: account.sessionCookie },
      });
    const remove = () =>
      requestWithEnv(
        "/v1/account",
        testEnv,
        mutation(
          account.sessionCookie,
          { confirmUserId: account.userId, confirmEmail: account.email },
          "DELETE",
        ),
      );
    const db = createDb(env.DB);
    const [member] = await db.select().from(s.member).where(eq(s.member.userId, account.userId));
    const id = crypto.randomUUID();
    await db.insert(s.polarSubscription).values({
      id,
      organizationId: member.organizationId,
      polarSubscriptionId: id,
      polarCustomerId: "customer",
      productId: "plan",
      status: "active",
      cancelAtPeriodEnd: true,
      periodEnd: new Date(Date.now() + 600000),
    });
    expect(await (await check()).json()).toMatchObject({
      canDelete: false,
      organizations: [{ subscription: { status: "active", cancelAtPeriodEnd: true } }],
    });
    expect((await remove()).status).toBe(409);
    await db
      .update(s.polarSubscription)
      .set({ status: "canceled", periodEnd: new Date(0) })
      .where(eq(s.polarSubscription.id, id));
    expect((await remove()).status).toBe(204);
  });

  it("accepts a fresh OIDC login on a passwordless server", async () => {
    const idp = await setUpFakeIdp();
    const email = uniqueId("oidc-delete") + "@example.com";
    const testEnv: RuntimeTestEnv = {
      ...community(email),
      AUTH_EMAIL_PASSWORD: "disabled",
      OIDC_DISCOVERY_URL: idp.discoveryUrl,
      OIDC_CLIENT_ID: idp.clientId,
      OIDC_CLIENT_SECRET: "test-oidc-client-secret",
    };
    const authorize = await startOidcSignIn(testEnv);
    signIdTokenForCallback(idp, authorize, { email, emailVerified: true, sub: uniqueId("sub") });
    const cookie = setCookieHeader(await completeOidcCallback(testEnv, authorize));
    const status = await requestWithEnv("/v1/account/deletion", testEnv, { headers: { cookie } });
    const { userId } = await status.json<{ userId: string }>();
    const response = await requestWithEnv(
      "/v1/account",
      testEnv,
      mutation(cookie, { confirmUserId: userId, confirmEmail: email }, "DELETE"),
    );
    expect(response.status).toBe(204);
    expect(
      await (await requestWithEnv("/v1/auth/get-session", testEnv, { headers: { cookie } })).json(),
    ).toBeNull();
  });
});
