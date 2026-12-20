import { createFakeIdp, type FakeIdp } from "../../helpers/fake-idp";
import { installFakeIdpFetch } from "./fake-idp-fetch";
import { requestWithEnv, type RuntimeTestEnv } from "./helpers";

type AuthorizeResult = {
  response: Response;
  url: URL;
  cookie: string;
};

export async function setUpFakeIdp(issuer = "https://fake-idp.test"): Promise<FakeIdp> {
  const idp = await createFakeIdp(issuer);
  installFakeIdpFetch(idp, {
    discoveryUrl: idp.discoveryUrl,
    jwksUrl: idp.jwksUrl,
    tokenUrl: idp.tokenUrl,
  });
  return idp;
}

export function apiOrigin(): string {
  return new URL(process.env.BETTER_AUTH_URL ?? "").origin;
}

export function setCookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((pair) => pair.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

export async function startOidcSignIn(testEnv: RuntimeTestEnv): Promise<AuthorizeResult> {
  const response = await requestWithEnv("/v1/auth/sign-in/social", testEnv, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider: "oidc",
      callbackURL: `${apiOrigin()}/dashboard`,
      errorCallbackURL: `${apiOrigin()}/sign-in-error`,
    }),
  });
  const body = (await response.json()) as { url?: string };
  if (!body.url) {
    throw new Error(
      `sign-in/social did not return an authorization url (status ${response.status})`,
    );
  }

  return { response, url: new URL(body.url), cookie: setCookieHeader(response) };
}

export async function completeOidcCallback(
  testEnv: RuntimeTestEnv,
  authorize: AuthorizeResult,
): Promise<Response> {
  const state = authorize.url.searchParams.get("state") ?? "";
  return await requestWithEnv(
    `/v1/auth/callback/oidc?code=fake-authorization-code&state=${encodeURIComponent(state)}`,
    testEnv,
    {
      redirect: "manual",
      headers: { cookie: authorize.cookie },
    },
  );
}

/** Signs an id_token that echoes the authorize request's nonce, so verification succeeds. */
export function signIdTokenForCallback(
  idp: FakeIdp,
  authorize: AuthorizeResult,
  overrides: { email?: string; sub?: string; emailVerified?: boolean } = {},
): void {
  const nonce = authorize.url.searchParams.get("nonce") ?? "";
  idp.tokenHandler = async () => ({
    status: 200,
    body: idp.tokenResponse(
      await idp.signIdToken({
        nonce,
        email: overrides.email,
        sub: overrides.sub,
        email_verified: overrides.emailVerified,
      }),
    ),
  });
}
