import { rmSync } from "node:fs";
import { expect, it, onTestFinished } from "vitest";
import { bootServer, signUpAndCreateVault } from "./harness";

it("requires vault removal, clears all sessions and lets the same email start over", async () => {
  const { api, server, dataDir, baseUrl, runtime } = await bootServer();
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  onTestFinished(() => runtime.dispose());
  onTestFinished(() => server.close());
  const account = await signUpAndCreateVault(api);
  const { email, password, sessionCookie: cookie, organizationId } = account;
  const headers = { origin: baseUrl, cookie, "content-type": "application/json" };
  const second = await fetch(baseUrl + "/v1/auth/sign-in/email", {
    method: "POST",
    headers,
    body: JSON.stringify({ email, password }),
  });
  expect(second.status).toBe(200);
  const otherCookie = second.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const status = () => fetch(baseUrl + "/v1/account/deletion", { headers });
  const remove = (sessionCookie = cookie) =>
    fetch(baseUrl + "/v1/account", {
      method: "DELETE",
      headers: { ...headers, cookie: sessionCookie },
      body: JSON.stringify({ confirmUserId: account.userId, confirmEmail: email }),
    });
  expect(await (await status()).json()).toMatchObject({
    userId: account.userId,
    canDelete: false,
    organizations: [{ id: organizationId, vaultCount: 1 }],
  });
  expect((await remove()).status).toBe(409);
  const purge = await fetch(baseUrl + "/v1/vaults/" + account.vaultId, {
    headers,
    method: "DELETE",
  });
  expect(await purge.json()).toMatchObject({ vault: { deletionStatus: "deleted" } });
  expect(await (await status()).json()).toMatchObject({ canDelete: true });
  const result = await remove();
  expect(result.status).toBe(204);
  expect(result.headers.get("set-cookie")).toMatch(/session_token=;.*max-age=0/i);
  for (const session of [cookie, otherCookie]) {
    const response = await fetch(baseUrl + "/v1/auth/get-session", {
      headers: { cookie: session },
    });
    expect(await response.json()).toBeNull();
  }
  expect((await remove()).status).toBe(401);
  const fresh = await api.signUpAccount({ email, password, name: "Fresh account" });
  expect(fresh.userId).not.toBe(account.userId);
  // An open dialog can still hold the previous account ID after another tab signs up.
  const staleConfirmation = await remove(fresh.sessionCookie);
  expect(staleConfirmation.status).toBe(409);
  expect(await staleConfirmation.json()).toMatchObject({ error: "deletion_blocked" });
  const orgs = await fetch(baseUrl + "/v1/organizations", {
    headers: { cookie: fresh.sessionCookie },
  });
  expect(await orgs.json()).toMatchObject({
    organizations: [{ id: expect.not.stringMatching(organizationId) }],
  });
});
