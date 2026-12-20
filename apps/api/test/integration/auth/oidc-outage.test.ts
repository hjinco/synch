import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

import * as oidcDiagnostics from "../../../src/server/modules/auth/oidc/diagnostics";
import { installFailingFetch } from "./fake-idp-fetch";
import { requestWithEnv, type RuntimeTestEnv } from "./helpers";

const FAKE_IDP_ISSUER = "https://fake-idp.test";
const DISCOVERY_URL = `${FAKE_IDP_ISSUER}/.well-known/openid-configuration`;
const OIDC_CLIENT_ID = "synch-test-client";
const OIDC_CLIENT_SECRET = "test-oidc-client-secret";
const REQUEST_COUNT = 25;
// Generous upper bound on emissions: proves boundedness (does not scale with
// request count) without pinning to the exact constant the GREEN
// implementation picks.
const MAX_EXPECTED_DIAGNOSTIC_EMISSIONS = 3;

function outageTestEnv(overrides: Partial<RuntimeTestEnv> = {}): RuntimeTestEnv {
  return {
    ...env,
    target: "managed",
    // Bypasses the managed-edition email-verification requirement so these
    // requests don't also need an EMAIL binding to construct Better Auth.
    DEV_MODE: true,
    OIDC_DISCOVERY_URL: DISCOVERY_URL,
    OIDC_CLIENT_ID,
    OIDC_CLIENT_SECRET,
    ...overrides,
  };
}

async function issueBlobRequests(testEnv: RuntimeTestEnv, count: number): Promise<Response[]> {
  // Blob transfers authenticate with sync tokens and must not perform
  // unrelated identity-provider discovery.
  const responses: Response[] = [];
  for (let i = 0; i < count; i++) {
    responses.push(
      await requestWithEnv(`/v1/vaults/outage-vault/blobs/outage-blob-${i}`, testEnv, {
        method: "GET",
      }),
    );
  }
  return responses;
}

async function flushMicrotasksAndTimers(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

describe("OIDC init diagnostics during an IdP outage", () => {
  let recordSpy: MockInstance<typeof oidcDiagnostics.recordOidcDiagnostic> | undefined;
  let rejections: PromiseRejectionEvent[];
  let onUnhandledRejection: (event: PromiseRejectionEvent) => void;

  beforeEach(() => {
    oidcDiagnostics.resetOidcDiagnosticsStateForTests();
    recordSpy = vi.spyOn(oidcDiagnostics, "recordOidcDiagnostic");

    rejections = [];
    onUnhandledRejection = (event) => {
      rejections.push(event);
    };
    addEventListener("unhandledrejection", onUnhandledRejection);
  });

  afterEach(() => {
    removeEventListener("unhandledrejection", onUnhandledRejection);
    recordSpy?.mockRestore();
  });

  it("does not start discovery for blob transfers or health checks", async () => {
    installFailingFetch({ discoveryUrl: DISCOVERY_URL });
    const testEnv = outageTestEnv();

    await issueBlobRequests(testEnv, REQUEST_COUNT);
    await requestWithEnv("/health", testEnv);
    await flushMicrotasksAndTimers();

    expect(recordSpy).not.toHaveBeenCalled();
  });

  it("bounds diagnostics across explicit OIDC requests during an outage", async () => {
    installFailingFetch({ discoveryUrl: DISCOVERY_URL });
    for (let i = 0; i < REQUEST_COUNT; i++) {
      const response = await requestWithEnv("/v1/auth/sign-in/social", outageTestEnv(), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "oidc" }),
      });
      expect(response.status).toBe(503);
    }
    expect(recordSpy!.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(recordSpy!.mock.calls.length).toBeLessThanOrEqual(MAX_EXPECTED_DIAGNOSTIC_EMISSIONS);
    expect(rejections).toHaveLength(0);
  });

  it("keeps password sessions working when discovery hangs, and bounds the OIDC response", async () => {
    installFailingFetch({ discoveryUrl: DISCOVERY_URL }, "hang");
    const testEnv = outageTestEnv();
    const response = await requestWithEnv("/v1/auth/sign-up/email", testEnv, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: `${crypto.randomUUID()}@example.com`,
        name: "Owner",
        password: "existing-password-123",
      }),
    });
    expect(response.status).toBe(200);
    const cookie = response.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const session = await requestWithEnv("/v1/auth/get-session", testEnv, { headers: { cookie } });
    expect(await session.json()).toMatchObject({ user: { name: "Owner" } });
    const oidc = await requestWithEnv("/v1/auth/sign-in/social", testEnv, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "oidc" }),
    });
    expect(oidc.status).toBe(503);
    expect(await oidc.json()).toMatchObject({ code: "OIDC_UNAVAILABLE" });
    expect(rejections).toHaveLength(0);
  }, 10_000);

  it("does not turn a discovery failure into an unhandled rejection", async () => {
    installFailingFetch({ discoveryUrl: DISCOVERY_URL });
    const testEnv = outageTestEnv();

    await issueBlobRequests(testEnv, REQUEST_COUNT);
    await flushMicrotasksAndTimers();

    expect(rejections).toHaveLength(0);
  });

  it("/health and static assets still respond while discovery is failing", async () => {
    installFailingFetch({ discoveryUrl: DISCOVERY_URL });
    const testEnv = outageTestEnv();

    const response = await requestWithEnv("/health", testEnv);

    // The throw happens inside plugin init, which only session-context
    // consumers await. A partial-config throw is different: it happens
    // before /health is even registered, and so takes /health down too.
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      service: "synch-api",
      version: expect.any(String),
    });
  });
});
