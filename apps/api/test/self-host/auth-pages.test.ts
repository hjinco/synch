import { mkdtempSync, rmSync } from "node:fs";
import { reserveFreePort } from "./port";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, describe, expect, it } from "vitest";
import { parseOidcProviderConfig } from "../../src/server/modules/auth/oidc/config";
import { OIDC_RETRY_COOLDOWN_MS } from "../../src/server/modules/auth/oidc/auth";
import { uniqueId } from "../helpers/api-client";
import { createFakeIdp } from "../helpers/fake-idp";
import { startFakeIdpServer } from "./fake-idp-server";
import {
  API_ROOT,
  spawnServer,
  killAndWaitForExit,
  SELF_HOST_ALLOWED_EMAIL,
  listPublicFiles,
  bootServer,
} from "./harness";

const OIDC_CLIENT_SECRET = "test-oidc-client-secret";

function setCookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((pair) => pair.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function startOidcSignIn(baseUrl: string): Promise<{ url: URL; cookie: string }> {
  const response = await fetch(`${baseUrl}/v1/auth/sign-in/social`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: baseUrl },
    body: JSON.stringify({
      provider: "oidc",
      callbackURL: `${baseUrl}/dashboard`,
      errorCallbackURL: `${baseUrl}/sign-in-error`,
    }),
  });
  const body = (await response.json()) as { url?: string };
  if (!body.url) {
    throw new Error(
      `sign-in/social did not return an authorization url (status ${response.status})`,
    );
  }
  return { url: new URL(body.url), cookie: setCookieHeader(response) };
}

describe("self-hosted Bun runtime: end-to-end sync", () => {
  it("serves the built assets, server-rendered auth pages and known SPA routes", async () => {
    const { dataDir, runtime, server, baseUrl } = await bootServer();
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const publicFiles = listPublicFiles(path.join(API_ROOT, "public"));
    expect(publicFiles).toEqual(expect.arrayContaining(["favicon.ico"]));

    for (const file of publicFiles) {
      const urlPath = `/${file}`;
      const response = await fetch(`${baseUrl}${urlPath}`);
      expect(response.status, urlPath).toBe(200);
      const contentType = response.headers.get("content-type") ?? "";
      if (file.endsWith(".html")) {
        expect(contentType, urlPath).toMatch(/^text\/html/);
      } else if (file.endsWith(".css")) {
        expect(contentType, urlPath).toMatch(/css/);
      } else if (file.endsWith(".js")) {
        expect(contentType, urlPath).toMatch(/javascript/);
      } else if (file.endsWith(".json")) {
        expect(contentType, urlPath).toMatch(/^application\/json/);
      } else if (file.endsWith(".txt")) {
        expect(contentType, urlPath).toMatch(/^text\/plain/);
      }
    }

    for (const page of [
      "/device",
      "/signin",
      "/signup",
      "/vaults",
      "/organizations",
      "/o/team/vaults",
      "/o/team/vaults/",
      "/invitations",
    ]) {
      const response = await fetch(`${baseUrl}${page}`);
      expect(response.status, page).toBe(200);
      expect(response.headers.get("content-type"), page).toMatch(/^text\/html/);
    }

    const trailingSlash = await fetch(`${baseUrl}/device/`);
    expect(trailingSlash.status).toBe(200);
    expect(trailingSlash.headers.get("content-type")).toMatch(/^text\/html/);

    const root = await fetch(`${baseUrl}/`);
    expect(root.status).toBe(404);
    await expect(root.json()).resolves.toMatchObject({ error: "not_found" });

    const missing = await fetch(`${baseUrl}/definitely-not-a-public-asset`);
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toMatchObject({ error: "not_found" });
  });

  it("completes an OIDC sign-in against the self-hosted Bun runtime using a real fake-IdP HTTP server", async () => {
    // Unlike the Workers-pool version of this test (test/integration/auth/oidc.test.ts),
    // nothing here patches globalThis.fetch: the fake IdP is a real,
    // locally-listening node:http server, and the Bun runtime's own
    // outbound calls to its token and JWKS endpoints go over a real socket -
    // proving the OIDC round trip on the one runtime the Workers integration
    // suite never exercises.
    const idpPort = await reserveFreePort();
    const idp = await createFakeIdp(`http://127.0.0.1:${idpPort}`);
    const idpServer = await startFakeIdpServer(idp);
    onTestFinished(() => idpServer.close());

    const oidc = parseOidcProviderConfig({
      discoveryUrl: idp.discoveryUrl,
      clientId: idp.clientId,
      clientSecret: OIDC_CLIENT_SECRET,
    });
    if (!oidc) {
      throw new Error("expected a fully-configured OIDC provider for this test");
    }

    const { dataDir, runtime, server, baseUrl } = await bootServer(undefined, oidc);
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const assertedEmail = `${uniqueId("oidc-bun-e2e")}@idp.example`;
    const authorize = await startOidcSignIn(baseUrl);
    const nonce = authorize.url.searchParams.get("nonce") ?? "";
    idp.tokenHandler = async () => ({
      status: 200,
      body: idp.tokenResponse(
        await idp.signIdToken({ nonce, sub: uniqueId("oidc-bun-sub"), email: assertedEmail }),
      ),
    });

    const state = authorize.url.searchParams.get("state") ?? "";
    const callback = await fetch(
      `${baseUrl}/v1/auth/callback/oidc?code=fake-authorization-code&state=${encodeURIComponent(state)}`,
      {
        redirect: "manual",
        headers: { cookie: authorize.cookie, origin: baseUrl },
      },
    );
    expect(callback.status).toBe(302);

    const session = await fetch(`${baseUrl}/v1/auth/get-session`, {
      headers: { cookie: setCookieHeader(callback), origin: baseUrl },
    });
    expect(session.status).toBe(200);
    const sessionJson = (await session.json()) as { user?: { email?: string } } | null;
    // Same assertion as the Workers-pool session test: the email IS the
    // identity contract, and this is what proves the round trip actually
    // created a session rather than merely returning a 302.
    expect(sessionJson?.user?.email).toBe(assertedEmail);
  });

  it("isolates password sign-in from an unreachable OIDC provider and recovers OIDC once it comes back, with no process restart", async () => {
    // Reserving a port without starting an IdP models a startup race.
    // Discovery starts only when the first OIDC request arrives.
    const idpPort = await reserveFreePort();
    const idp = await createFakeIdp(`http://127.0.0.1:${idpPort}`);

    const oidc = parseOidcProviderConfig({
      discoveryUrl: idp.discoveryUrl,
      clientId: idp.clientId,
      clientSecret: OIDC_CLIENT_SECRET,
    });
    if (!oidc) {
      throw new Error("expected a fully-configured OIDC provider for this test");
    }

    const { dataDir, runtime, server, baseUrl } = await bootServer(undefined, oidc);
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    onTestFinished(() => runtime.dispose());
    onTestFinished(() => server.close());

    const signUpBody = JSON.stringify({
      email: SELF_HOST_ALLOWED_EMAIL,
      password: "correct horse battery staple",
      name: "Isolation",
    });

    // Password sign-up has nothing to do with OIDC. An unrelated
    // provider's discovery failure must not take it down too -- this
    // request must finish without starting OIDC discovery at all.
    const signUpWhileUnreachable = await fetch(`${baseUrl}/v1/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: signUpBody,
    });
    expect(signUpWhileUnreachable.status, await signUpWhileUnreachable.text()).toBeLessThan(300);

    // Provider configuration stays advertised so browser users can retry.
    const providersWhileUnreachable = await fetch(`${baseUrl}/signin`);
    await expect(providersWhileUnreachable.text()).resolves.toContain(
      ">Continue with Single sign-on<",
    );

    const oidcSignInWhileUnreachable = await fetch(`${baseUrl}/v1/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ provider: "oidc", callbackURL: `${baseUrl}/dashboard` }),
    });
    expect(oidcSignInWhileUnreachable.status).toBe(503);

    // Bring the provider up: same process, same runtime, no restart.
    const idpServer = await startFakeIdpServer(idp);
    onTestFinished(() => idpServer.close());

    // The rebuild cooldown means a request landing immediately after the
    // provider comes back can still be served the stale "unavailable"
    // state -- recovery is bounded by the cooldown window, not instant.
    // Waiting it out here is what makes the assertions below about actual
    // recovery, rather than about how quickly it happens.
    await new Promise((resolve) => setTimeout(resolve, OIDC_RETRY_COOLDOWN_MS + 250));

    // Once the cooldown has elapsed, the next request must retry discovery
    // instead of replaying a permanently cached failure -- a full
    // authorize/callback/get-session round trip, same as the "completes an
    // OIDC sign-in" case above, proves OIDC sign-in itself works again, not
    // just that some flag flipped.
    const assertedEmail = `${uniqueId("oidc-recovery")}@idp.example`;
    const authorize = await startOidcSignIn(baseUrl);
    const nonce = authorize.url.searchParams.get("nonce") ?? "";
    idp.tokenHandler = async () => ({
      status: 200,
      body: idp.tokenResponse(
        await idp.signIdToken({ nonce, sub: uniqueId("oidc-recovery-sub"), email: assertedEmail }),
      ),
    });

    const state = authorize.url.searchParams.get("state") ?? "";
    const callback = await fetch(
      `${baseUrl}/v1/auth/callback/oidc?code=fake-authorization-code&state=${encodeURIComponent(state)}`,
      {
        redirect: "manual",
        headers: { cookie: authorize.cookie, origin: baseUrl },
      },
    );
    expect(callback.status).toBe(302);

    const session = await fetch(`${baseUrl}/v1/auth/get-session`, {
      headers: { cookie: setCookieHeader(callback), origin: baseUrl },
    });
    expect(session.status).toBe(200);
    const sessionJson = (await session.json()) as { user?: { email?: string } } | null;
    expect(sessionJson?.user?.email).toBe(assertedEmail);

    // The recovery is now also visible in what the sign-in page would show.
    const providersAfterRecovery = await fetch(`${baseUrl}/signin`);
    await expect(providersAfterRecovery.text()).resolves.toContain(
      ">Continue with Single sign-on<",
    );
  });

  it("exits non-zero at boot when the OIDC config is partial", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "synch-self-host-e2e-oidc-partial-"));
    onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
    const port = await reserveFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const child = spawnServer({
      DATA_DIR: dataDir,
      PORT: String(port),
      PUBLIC_URL: baseUrl,
      BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret",
      AUTH_ALLOWED_EMAILS: SELF_HOST_ALLOWED_EMAIL,
      SYNC_TOKEN_SECRET: "test-sync-token-secret-test-sync",
      // Exactly one of the three OIDC_* variables that gate
      // parseOidcProviderConfig - the other two below are the ones the
      // boot failure must name.
      OIDC_CLIENT_ID: "partial-oidc-client-id",
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    onTestFinished(() => killAndWaitForExit(child));

    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error(`self-host process did not exit within 10s (stderr: ${stderr})`)),
          10_000,
        );
        child.once("exit", (code, signal) => {
          clearTimeout(timeout);
          resolve({ code, signal });
        });
      },
    );

    // The Bun runtime is the one place fail-loudly is achievable at boot -
    // unlike Cloudflare, which has no boot step and only surfaces this as a
    // request-time error. `MissingOidcVariablesError`'s message names every
    // missing variable, and that is what console.error prints to stderr here.
    expect(exit.code).not.toBe(0);
    expect(stderr).toContain("OIDC_DISCOVERY_URL");
    expect(stderr).toContain("OIDC_CLIENT_SECRET");
  });
});
