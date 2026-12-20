import { beforeEach, expect, it, onTestFinished, vi } from "bun:test";
import { resetObsidianMocks, setRequestUrlMock } from "../test-stubs/obsidian";
import { SynchOrganizationRoleService } from "./organization-role-service";

beforeEach(() => {
  resetObsidianMocks();
  vi.restoreAllMocks();
});

const vaults = { status: 200, json: { vaults: [
  { id: "other-vault", name: "Other", organizationId: "personal" },
  { id: "connected", name: "Work", organizationId: "shared" },
] } };
const organizations = { status: 200, json: { organizations: [
  { id: "personal", name: "Personal", role: "owner" },
  { id: "shared", name: "Shared", role: "member" },
] } };

function fixture() {
  const context = {
    vaultId: "connected" as string | null,
    base: "https://api.synch.run",
    token: "token",
    authenticated: true,
  };
  const refreshUi = vi.fn();
  const service = new SynchOrganizationRoleService({
    getRemoteVaultId: () => context.vaultId,
    getApiBaseUrl: () => context.base,
    hasAuthenticatedSession: () => context.authenticated,
    getAuthSessionToken: () => context.token,
    refreshUi,
  });
  return { context, refreshUi, service };
}

function mockLists(vaultResponse: unknown = vaults, organizationResponse: unknown = organizations) {
  const request = vi.fn(async (input: unknown) => {
    const path = new URL((input as { url: string }).url).pathname;
    if (path === "/v1/vaults") return vaultResponse;
    if (path === "/v1/organizations") return organizationResponse;
    throw new Error(`Unexpected settings request: ${path}`);
  });
  setRequestUrlMock(request);
  return request;
}

it("fetches both lists in parallel, shares pending requests, and caches only the connected vault", async () => {
  const pending = Promise.withResolvers<unknown>();
  const request = mockLists(pending.promise);
  const { service, refreshUi } = fixture();
  expect(service.getOrganizationRole()).toBeNull();
  expect(service.getOrganizationId()).toBeUndefined();
  expect(request).not.toHaveBeenCalled();
  const checks = [service.ensureOrganizationRoleCheck(), service.ensureOrganizationRoleCheck()];
  expect(request).toHaveBeenCalledTimes(2);
  pending.resolve(vaults);
  await Promise.all(checks);
  await service.ensureOrganizationRoleCheck();
  expect(service.getOrganizationRole()).toBe("member");
  expect(service.getOrganizationId()).toBe("shared");
  expect(service.getVaultName()).toBe("Work");
  expect(request).toHaveBeenCalledTimes(2);
  expect(refreshUi).toHaveBeenCalledTimes(1);
});

it.each(["token", "base", "vaultId"] as const)("discards late responses after a change in %s", async (key) => {
  const response = Promise.withResolvers<unknown>();
  mockLists(vaults, response.promise);
  const { service, context, refreshUi } = fixture();
  const pending = service.ensureOrganizationRoleCheck();
  context[key] = "other";
  response.resolve(organizations);
  await pending;
  expect(service.getOrganizationRole()).toBeNull();
  expect(service.getVaultName()).toBeUndefined();
  expect(service.getOrganizationId()).toBeUndefined();
  expect(refreshUi).not.toHaveBeenCalled();
});

it("hides management when role lookup fails and throttles retries", async () => {
  const request = vi.fn(async () => { throw new Error("offline"); });
  setRequestUrlMock(request);
  const { service } = fixture();
  await service.ensureOrganizationRoleCheck();
  await service.ensureOrganizationRoleCheck();
  expect(service.getOrganizationRole()).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
});

it("clears settings immediately on vault changes, disconnection, and sign-out", async () => {
  const request = mockLists();
  const { service, context } = fixture();
  await service.ensureOrganizationRoleCheck();
  expect(service.getOrganizationRole()).toBe("member");
  context.vaultId = "other-vault";
  expect(service.getVaultName()).toBeUndefined();
  expect(service.getOrganizationRole()).toBeNull();
  await service.ensureOrganizationRoleCheck();
  expect(service.getOrganizationRole()).toBe("owner");
  expect(service.getOrganizationId()).toBe("personal");
  context.authenticated = false;
  await service.ensureOrganizationRoleCheck();
  expect(service.getOrganizationRole()).toBeNull();
  context.authenticated = true;
  context.vaultId = null;
  await service.ensureOrganizationRoleCheck();
  expect(service.getOrganizationId()).toBeUndefined();
  expect(request).toHaveBeenCalledTimes(4);
});

it.each([404, 401, 403, 503])("distinguishes an unavailable organization API from HTTP %s", async (status) => {
  const request = mockLists(vaults, { status, json: {} });
  const { service, context } = fixture();
  await service.ensureOrganizationRoleCheck();
  await service.ensureOrganizationRoleCheck();
  expect(service.getOrganizationRole()).toBeNull();
  expect(service.isOrganizationRoleApiUnavailable()).toBe(status === 404);
  expect(request).toHaveBeenCalledTimes(2);

  context.token = "other-account";
  expect(service.isOrganizationRoleApiUnavailable()).toBe(false);
});

it("does not infer legacy management from a missing vault or failed vault lookup", async () => {
  const { service, context } = fixture();
  mockLists({ status: 200, json: { vaults: [] } }, { status: 404, json: {} });
  await service.ensureOrganizationRoleCheck();
  expect(service.isOrganizationRoleApiUnavailable()).toBe(false);
  context.token = "another";
  mockLists({ status: 404, json: {} });
  await service.ensureOrganizationRoleCheck();
  expect(service.isOrganizationRoleApiUnavailable()).toBe(false);
  expect(service.getOrganizationRole()).toBeNull();
});

it("clears the unavailable API state after a successful retry", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  onTestFinished(() => { now.mockRestore(); });
  mockLists(vaults, { status: 404, json: {} });
  const { service } = fixture();
  await service.ensureOrganizationRoleCheck();
  expect(service.isOrganizationRoleApiUnavailable()).toBe(true);

  expect(service.getVaultName()).toBe("Work");
  now.mockReturnValue(31_000);
  expect(service.getVaultName()).toBeUndefined();
  mockLists();
  await service.ensureOrganizationRoleCheck();
  expect(service.isOrganizationRoleApiUnavailable()).toBe(false);
  expect(service.getOrganizationRole()).toBe("member");
});

it("does not enable legacy management for malformed organization data", async () => {
  mockLists(vaults, { status: 200, json: { organizations: null } });
  const { service } = fixture();
  await service.ensureOrganizationRoleCheck();
  expect(service.isOrganizationRoleApiUnavailable()).toBe(false);
  expect(service.getOrganizationRole()).toBeNull();
});

it("drops a late settings response even when reconnecting to the same vault", async () => {
  const pending = Promise.withResolvers<unknown>();
  mockLists(pending.promise);
  const { service } = fixture();
  const oldCheck = service.ensureOrganizationRoleCheck();
  service.clear();
  pending.resolve(vaults);
  await oldCheck;
  expect(service.getVaultName()).toBeUndefined();
  expect(service.getOrganizationRole()).toBeNull();

  mockLists();
  await service.ensureOrganizationRoleCheck();
  expect(service.getVaultName()).toBe("Work");
});
