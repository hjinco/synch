import { afterEach, expect, it, vi } from "bun:test";
import { openVault, signInSession } from "./account";

afterEach(() => vi.unstubAllGlobals());

it("reports a missing password wrapper before attempting to decrypt", async () => {
  for (const wrappers of [[], [{ kind: "recovery" }], [{ kind: "password" }]]) {
    vi.stubGlobal("fetch", async () => Response.json({ wrappers }));
    await expect(openVault("http://localhost", "session=test", "vault")).rejects.toThrow("missing password wrapper");
  }
});

it("includes the failed action and status in account request errors", async () => {
  vi.stubGlobal("fetch", async () => new Response("Unauthorized", { status: 401 }));
  await expect(signInSession("http://localhost")).rejects.toThrow("sign-in: 401 Unauthorized");
});
