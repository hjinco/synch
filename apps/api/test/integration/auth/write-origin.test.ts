import { exports as workerExports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { signUpAccount, signUpAndCreateVault } from "../../helpers/api";

const vaultId = "a7b4782c-6282-4365-a755-a409d2696e8d";

function request(method: string, path: string, headers: Record<string, string>) {
  return workerExports.default.fetch(
    new Request(new URL(path, process.env.BETTER_AUTH_URL), { method, headers }),
  );
}

describe("session write origins", () => {
  it("rejects cookie writes without a trusted Origin across sharing, vault and billing", async () => {
    const { sessionCookie } = await signUpAccount();
    for (const [method, path] of [
      ["PATCH", "/v1/organizations/org"],
      ["POST", "/v1/invitations/invite/accept"],
      ["POST", `/v1/vaults/${vaultId}/key-requests`],
      ["PUT", `/v1/vaults/${vaultId}/password-wrapper`],
      ["POST", "/v1/billing/portal"],
    ]) {
      for (const origin of [undefined, "https://external.example"]) {
        const headers: Record<string, string> = { cookie: sessionCookie };
        if (origin) headers.origin = origin;
        const response = await request(method, path, headers);
        expect(response.status, path).toBe(403);
        expect(await response.json()).toEqual({
          error: "invalid_origin",
          message: "Request origin is not trusted",
        });
      }
    }
  });

  it("accepts trusted browser writes and Bearer writes without Origin", async () => {
    const { sessionCookie } = await signUpAccount();
    const path = `/v1/vaults/${vaultId}/grants`;
    const browser = await request("POST", path, {
      cookie: sessionCookie,
      origin: new URL(path, process.env.BETTER_AUTH_URL).origin,
    });
    const bearer = await request("POST", path, {
      authorization: `Bearer ${sessionCookie.slice(sessionCookie.indexOf("=") + 1)}`,
    });
    for (const response of [browser, bearer]) {
      expect(response.status).toBe(410);
      expect(await response.json()).toMatchObject({ error: "organization_access_inherited" });
    }
  });

  it("only persists valid organization names from trusted browser or Bearer writes", async () => {
    const { sessionCookie, organizationId } = await signUpAndCreateVault();
    const path = "/v1/organizations/" + organizationId;
    const url = new URL(path, process.env.BETTER_AUTH_URL);
    const browser = { cookie: sessionCookie, origin: url.origin };
    const rename = (headers: Record<string, string>, name: string) =>
      workerExports.default.fetch(
        new Request(url, {
          method: "PATCH",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ name }),
        }),
      );
    const readName = async () => {
      const response = await request("GET", path, browser);
      expect(response.status).toBe(200);
      return (await response.json<{ name: string }>()).name;
    };

    const limit = "a".repeat(100);
    expect((await rename(browser, limit)).status).toBe(200);
    expect((await rename(browser, limit + "b")).status).toBe(400);
    expect((await rename({ cookie: sessionCookie }, "Missing origin")).status).toBe(403);
    expect(
      (await rename({ ...browser, origin: "https://external.example" }, "External")).status,
    ).toBe(403);
    expect(await readName()).toBe(limit);

    const authorization = "Bearer " + sessionCookie.slice(sessionCookie.indexOf("=") + 1);
    expect((await rename({ authorization }, "Updated")).status).toBe(200);
    expect(await readName()).toBe("Updated");
  });

  it("preserves the order of session and Origin errors on unauthenticated writes", async () => {
    expect((await request("POST", "/v1/invitations/invite/accept", {})).status).toBe(401);
    expect((await request("POST", "/v1/vaults", {})).status).toBe(403);
    expect((await request("POST", "/v1/billing/change", {})).status).toBe(403);
  });
});
