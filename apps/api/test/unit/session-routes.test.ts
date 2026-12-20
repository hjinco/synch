import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { testId } from "../helpers/uuid";
import { onError } from "../../src/server/http/errors";
import type { SessionReader } from "../../src/server/modules/auth";
import { registerBillingRoutes } from "../../src/server/modules/billing";
import { registerSharingRoutes } from "../../src/server/modules/sharing";
import { registerSyncAccessRoutes } from "../../src/server/modules/sync";
import { registerVaultRoutes } from "../../src/server/modules/vault";
import { createRequireTrustedWriteOrigin } from "../../src/server/platform/http/trusted-write-origin";

const origin = "https://app.example";
const id = testId("session-route");
const readSession = vi.fn<SessionReader["readSession"]>();
const service = vi.fn((): never => {
  throw new Error("Rejected requests must stop before the service");
});

const browser = new Hono();
const sessionReader = { readSession };
const guards = {
  sessionReader,
  requireTrustedWriteOrigin: createRequireTrustedWriteOrigin([origin]),
};
registerVaultRoutes(browser, {
  ...guards,
  vaultService: {
    createVault: service,
    deleteVault: service,
    getAccessibleVault: service,
    listVaults: service,
    getVaultBootstrap: service,
    replacePasswordWrapper: service,
  },
});
registerSharingRoutes(browser, {
  ...guards,
  sharing: {
    requireOrganization: service,
    requireVault: service,
    requireSharing: service,
    listOrganizations: service,
    listMembers: service,
    listInvitations: service,
    organization: service,
    rename: service,
    changeMember: service,
    invite: service,
    resend: service,
    cancel: service,
    invitation: service,
    respond: service,
    listKeyRequests: service,
    getKeyRequest: service,
    startKeyRequest: service,
    approveKeyRequest: service,
    completeKeyRequest: service,
    flushRefreshes: service,
  },
});
registerBillingRoutes(browser, {
  ...guards,
  billingService: {
    createCheckout: service,
    changeSubscriptionPlan: service,
    createCustomerPortalSession: service,
    readBillingStatus: service,
  },
});

const app = new Hono();
app.route("/", browser);
registerSyncAccessRoutes(app, { sessionReader, syncTokenIssuer: { issueSyncToken: service } });
app.onError(onError);

// Hono records a row per middleware. Exercise each method and path once.
function endpoints(router: Hono) {
  const routes = new Map<string, { method: string; path: string }>();
  for (const { method, path } of router.routes) {
    routes.set(method + " " + path, { method, path });
  }
  return [...routes.values()];
}

function requestPath(path: string) {
  return path.replace(/:\w+/g, id);
}

const writes = endpoints(browser).filter(({ method }) => method !== "GET");

beforeEach(() => {
  service.mockClear();
  readSession.mockReset().mockResolvedValue({
    user: { id, name: "Member", email: "member@example.com" },
    session: { id: "session", activeOrganizationId: null, expiresAt: Date.now() + 60_000 },
  });
});

describe("session authentication", () => {
  it.each(endpoints(app))("$method $path requires a session", async ({ method, path }) => {
    readSession.mockResolvedValue(null);
    const response = await app.request(requestPath(path), { method, headers: { origin } });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ error: "unauthorized" });
    expect(readSession).toHaveBeenCalledOnce();
    expect(service).not.toHaveBeenCalled();
  });
});

describe("browser writes", () => {
  it.each(writes)("$method $path requires a trusted Origin", async ({ method, path }) => {
    for (const source of [undefined, "https://external.example"]) {
      const headers = new Headers({ cookie: "session=test" });
      if (source) headers.set("origin", source);
      const response = await app.request(requestPath(path), { method, headers });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: "invalid_origin" });
      expect(service).not.toHaveBeenCalled();
    }
  });
});

describe("request validation", () => {
  const organization = `/v1/organizations/${id}`;
  const vault = `/v1/vaults/${id}`;
  it.each([
    ["PATCH", organization, {}],
    ["PATCH", organization, { name: "   " }],
    ["PATCH", organization, { name: "a".repeat(101) }],
    ["PATCH", organization, { name: 42 }],
    ["PATCH", organization, { name: "Org", unexpected: true }],
    ["PATCH", organization + "/members/" + id, { role: "unknown" }],
    ["POST", organization + "/invitations", { email: "invalid" }],
    ["POST", "/v1/vaults", { name: "Vault" }],
    ["PUT", vault + "/password-wrapper", { envelope: {} }],
    ["POST", vault + "/key-requests", { id, publicKey: 42 }],
    ["POST", vault + "/key-requests/" + id + "/approve", { envelope: {} }],
    ["POST", vault + "/key-requests/" + id + "/complete", {}],
    ["POST", "/v1/sync/token", { vaultId: id }],
    ["POST", "/v1/sync/token", { vaultId: id, localVaultId: id, resumeSync: "true" }],
  ] as const)("%s %s rejects invalid input %#", async (method, path, body) => {
    const response = await app.request(path, {
      method,
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(400);
    expect(service).not.toHaveBeenCalled();
  });
});
