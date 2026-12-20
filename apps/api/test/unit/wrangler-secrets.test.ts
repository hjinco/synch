import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { parse } from "jsonc-parser";
import { describe, expect, it } from "vitest";

const packageJsonPath = new URL("../../package.json", import.meta.url);

const oidcVariables = ["OIDC_DISCOVERY_URL", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const;

function requiredSecrets(file: string): string[] {
  const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
  return parse(text, [], { allowTrailingComma: true }).secrets.required;
}

describe("Wrangler secrets.required", () => {
  it.each(["wrangler.jsonc", "wrangler.managed.jsonc"])(
    "keeps OIDC variables optional in %s",
    (file) => {
      const required = requiredSecrets(file);
      for (const variable of oidcVariables) expect(required).not.toContain(variable);
    },
  );

  it("keeps AUTH_ALLOWED_EMAILS required only for self-hosting", () => {
    expect(requiredSecrets("wrangler.jsonc")).toContain("AUTH_ALLOWED_EMAILS");
    expect(requiredSecrets("wrangler.managed.jsonc")).not.toContain("AUTH_ALLOWED_EMAILS");
  });

  it("documents each new OIDC variable in package.json's cloudflare.bindings", () => {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
      cloudflare?: { bindings?: Record<string, unknown> };
    };
    const bindings = packageJson.cloudflare?.bindings ?? {};

    for (const variable of [
      ...oidcVariables,
      "OIDC_PROVIDER_NAME",
      "OIDC_SCOPES",
      "AUTH_EMAIL_PASSWORD",
    ]) {
      expect(bindings, `cloudflare.bindings is missing "${variable}"`).toHaveProperty(variable);
    }
  });
});
